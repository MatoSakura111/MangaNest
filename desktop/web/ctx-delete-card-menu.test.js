'use strict';
/* 动画卡片右键菜单「删除卡片 / 彻底删除」与 appConfirm 危险样式的行为测试。
 * 全部用 vm 真实加载被测 JS（core.js 的 ANICTX_ITEMS 定义、icons.js、anime/ctx-purge.js、
 * core/dialog.js），派发真实 click / 调用导出函数后断言请求、DOM class 与文案对象属性。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeEl(id) {
  const listeners = {};
  const el = {
    id: id || '',
    tagName: 'DIV',
    _cls: new Set(),
    _attrs: {},
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    style: {},
    className: '',
    offsetWidth: 0,
    offsetHeight: 0,
    classList: {
      add(...c) { c.forEach((x) => el._cls.add(x)); },
      remove(...c) { c.forEach((x) => el._cls.delete(x)); },
      toggle(c, f) {
        if (f === undefined) { if (el._cls.has(c)) el._cls.delete(c); else el._cls.add(c); return el._cls.has(c); }
        if (f) el._cls.add(c); else el._cls.delete(c);
        return !!f;
      },
      contains(c) { return el._cls.has(c); },
    },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    fire(t, ev) { (listeners[t] || []).forEach((fn) => fn(ev || {})); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    remove() { el._removed = true; },
    getAttribute(n) { return Object.prototype.hasOwnProperty.call(el._attrs, n) ? el._attrs[n] : null; },
    setAttribute(n, v) { el._attrs[n] = v; },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(el._attrs, n); },
  };
  return el;
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

/** 从 core.js 抽出 `window.ANICTX_ITEMS = [...]` 真实片段，在 vm 里运行得到运行时数组。 */
function loadAnictxItems() {
  const src = read('core.js');
  const start = src.indexOf('window.ANICTX_ITEMS = [');
  const end = src.indexOf('\n];', start);
  assert.ok(start >= 0 && end > start, '定位 core.js 的 ANICTX_ITEMS');
  const sb = {};
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(src.slice(start, end + 3), sb, { filename: 'core.js#ANICTX_ITEMS' });
  return sb.ANICTX_ITEMS;
}

function iconsDocument() {
  return {
    readyState: 'complete',
    addEventListener() {},
    querySelectorAll() { return []; },
    getElementById() { return null; },
  };
}

function loadIconsInto(sandbox) {
  vm.runInContext(read('icons.js'), sandbox, { filename: 'icons.js' });
  return sandbox.ICON;
}

/** 构造 ctx-purge.js 的运行沙箱：真实 ANICTX_ITEMS + 真实 icons.js + 真实 ctx-purge.js 源码。 */
function loadCtx(opts) {
  opts = opts || {};
  const dir = opts.dir || 'D:\\Anime\\测试番';
  const name = opts.name || '测试番';
  const items = loadAnictxItems();
  const calls = { posts: [], toasts: [], confirms: [], load: 0, pollDl: 0, sum: [], syncSelUI: 0, deferred: null, ctxEl: null };

  const document = {
    readyState: 'complete',
    activeElement: null,
    getElementById() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) {
      const e = makeEl(tag);
      e.tagName = String(tag).toUpperCase();
      calls.ctxEl = e;
      return e;
    },
    body: {
      appendChild(el) { calls.appendedEl = el; },
    },
  };

  const dataObj = { series: [{ dir, name, count: 1, bytes: 0 }], total: 1, episodes: 1, bytes: 0 };
  const C = {
    byDir(d) { return d === dir ? { dir, name } : null; },
    completionInfo() { return null; },
    body: { querySelector() { return null; } },
    cssEsc(s) { return String(s).replace(/["\\]/g, '\\$&'); },
    SELSET: { [dir]: true },
    SEL: new Set(),
    syncSelUI() { calls.syncSelUI++; },
    data() { return dataObj; },
    setSum(t) { calls.sum.push(String(t)); },
    load() { calls.load++; },
    pollDl() { calls.pollDl++; },
    escPush() { return function () {}; },
    openDetail() {},
    playFirst() {},
    toggleSeriesFinished() {},
    openUrl() {},
    openSite() {},
    setSel() {},
    clearSel() {},
  };

  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp, Math, Date, isNaN,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    document,
    navigator: {},
    addEventListener() {},
    innerWidth: 1200,
    innerHeight: 800,
    ANICTX_ITEMS: items,
    MHCFG: { get: () => Promise.resolve({ config: {} }) },
    escAttr(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); },
    fmtBytes(n) { return String(n) + ' B'; },
    post(url, body) {
      calls.posts.push({ url, body });
      if (opts.post) return opts.post(url, body, calls);
      return Promise.resolve({ ok: true, tasks: 0, taskErrors: [] });
    },
    api() { return Promise.resolve({ config: {} }); },
    toast(m) { calls.toasts.push(String(m)); },
    appConfirm(msg, o) {
      calls.confirms.push({ msg: String(msg), opts: o });
      const idx = calls.confirms.length;
      const result = opts.confirm ? opts.confirm(idx) : false;
      return Promise.resolve(result);
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  loadIconsInto(sandbox);
  vm.runInContext(read('anime/ctx-purge.js'), sandbox, { filename: 'anime/ctx-purge.js' });
  assert.equal(typeof sandbox.MHANIME_CTX, 'function', 'ctx-purge.js 导出 MHANIME_CTX');
  const api = sandbox.MHANIME_CTX(C);
  calls.ctxEl = null;
  return { sandbox, api, calls, C, dir, name, dataObj };
}

function parseButtons(html) {
  const out = {};
  const re = /<button([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const idm = /data-anictx="([^"]+)"/.exec(attrs);
    if (!idm) continue;
    out[idm[1]] = {
      attrs,
      inner: m[2],
      text: m[2].replace(/<[^>]*>/g, ''),
    };
  }
  return out;
}

test('① ANICTX_ITEMS 契约 + icons.js 图标存在性', () => {
  const items = loadAnictxItems();
  const nonSep = items.filter((x) => !x.sep);
  const ids = nonSep.map((x) => x.id);
  assert.deepEqual(Array.from(ids), ['open', 'play', 'finished', 'dir', 'copy', 'bgm', 'block', 'purge']);

  const block = nonSep.find((x) => x.id === 'block');
  assert.ok(block, '存在 block 项');
  assert.equal(block.label, '删除卡片（保留文件）');
  assert.notEqual(block.icon, 'eye');
  assert.ok(!block.danger, 'block 非 danger 红项');

  const purge = nonSep.find((x) => x.id === 'purge');
  assert.ok(purge, '存在 purge 项');
  assert.equal(purge.label, '彻底删除（含文件 / 任务）');
  assert.equal(purge.danger, true);
  assert.equal(purge.icon, 'trash');

  const sb = { console, document: iconsDocument() };
  sb.window = sb;
  vm.createContext(sb);
  const ICON = loadIconsInto(sb);
  assert.equal(ICON.has(block.icon), true, 'block 图标在 icons.js 的 P 表中存在');
  assert.equal(ICON.has(purge.icon), true, 'purge 图标在 icons.js 的 P 表中存在');
  assert.ok(ICON.svg(block.icon, 15).indexOf('<svg') >= 0, 'block 图标能生成 svg');
});

test('② 菜单真实渲染与 block 点击只发 /api/anime/block', async () => {
  const r = loadCtx({ dir: 'D:\\Anime\\测试番A', name: '测试番A' });
  r.api.showCtx(120, 80, r.dir);
  const ctxEl = r.calls.ctxEl;
  assert.ok(ctxEl, 'ensureCtx 创建了菜单容器');
  assert.equal(ctxEl.id, 'aniCtx');
  assert.equal(ctxEl.classList.contains('show'), true, '菜单已显示');

  const btns = parseButtons(ctxEl.innerHTML);
  assert.ok(btns.block, '菜单含 block 按钮');
  assert.equal(btns.block.text, '删除卡片（保留文件）');
  assert.equal(/\bdanger\b/.test(btns.block.attrs), false, 'block 按钮不带 danger 类');
  assert.ok(btns.block.inner.indexOf('<svg') >= 0, 'block 按钮渲染了图标 svg');
  assert.ok(btns.purge, '菜单含 purge 按钮');
  assert.equal(/\bclass="[^"]*\bdanger\b/.test(btns.purge.attrs), true, 'purge 按钮带 danger 类');
  assert.equal(btns.purge.text, '彻底删除（含文件 / 任务）');

  // 通过容器上绑定的 click 委托触发 block 动作
  const targetBtn = {
    getAttribute(n) { return n === 'data-anictx' ? 'block' : null; },
    closest(sel) { return sel === 'button[data-anictx]' ? targetBtn : null; },
  };
  ctxEl.fire('click', { target: targetBtn });
  await flush();

  assert.equal(r.calls.posts.length, 1, '只发出 1 个请求');
  assert.equal(r.calls.posts[0].url, '/api/anime/block');
  assert.deepEqual(JSON.parse(JSON.stringify(r.calls.posts[0].body)), { dir: r.dir, on: true });
  const bad = r.calls.posts.filter((p) => /purge|reveal|anime\/delete|anime\/remove/i.test(p.url));
  assert.equal(bad.length, 0, '绝无 purge / 文件删除类请求');
  assert.equal(r.C.SELSET[r.dir], undefined, '已从 SELSET 移除');
  assert.equal(r.dataObj.series.length, 0, '卡片已乐观移除');

  const toastHit = r.calls.toasts.find((t) => t.indexOf('删除卡片') >= 0 && t.indexOf('文件') >= 0);
  assert.ok(toastHit, 'toast 文案含「删除卡片」和「文件」');
});

test('②b blockSeries 在 MHUNDO.defer 存在时走撤销提示且 run() 才发请求', async () => {
  const r = loadCtx({ dir: 'D:\\Anime\\测试番B', name: '测试番B' });
  r.sandbox.MHUNDO = {
    defer(o) { r.calls.deferred = o; },
  };
  r.api.showCtx(50, 50, r.dir);
  const ctxEl = r.calls.ctxEl;
  const targetBtn = {
    getAttribute(n) { return n === 'data-anictx' ? 'block' : null; },
    closest(sel) { return sel === 'button[data-anictx]' ? targetBtn : null; },
  };
  ctxEl.fire('click', { target: targetBtn });
  await flush();

  assert.ok(r.calls.deferred, '调用了 MHUNDO.defer');
  assert.ok(r.calls.deferred.msg.indexOf('删除卡片') >= 0);
  assert.ok(r.calls.deferred.msg.indexOf('文件') >= 0);
  assert.equal(r.calls.posts.length, 0, 'defer 阶段尚未发后端请求');

  await r.calls.deferred.run();
  await flush();
  assert.equal(r.calls.posts.length, 1);
  assert.equal(r.calls.posts[0].url, '/api/anime/block');
  assert.deepEqual(JSON.parse(JSON.stringify(r.calls.posts[0].body)), { dir: r.dir, on: true });
});

test('③ purgeSeries：取消不发请求，确认后发恰好 1 次 /api/anime/purge', async () => {
  const s = { dir: 'D:\\Anime\\待彻底删', name: '待彻底删' };
  const r = loadCtx({
    dir: s.dir,
    name: s.name,
    confirm: (n) => n !== 1, // 第 1 次取消，第 2 次确认
  });

  r.api.purgeSeries(s);
  await flush();
  assert.equal(r.calls.confirms.length, 1);
  assert.equal(r.calls.confirms[0].opts && r.calls.confirms[0].opts.danger, true, 'opts.danger===true');
  assert.ok(r.calls.confirms[0].msg.indexOf('Windows 回收站') >= 0, 'msg 含 Windows 回收站');
  assert.equal(r.calls.posts.length, 0, '取消时没有发任何 POST');

  r.api.purgeSeries(s);
  await flush();
  assert.equal(r.calls.confirms.length, 2);
  const purgePosts = r.calls.posts.filter((p) => p.url === '/api/anime/purge');
  assert.equal(purgePosts.length, 1, '确认后恰好发 1 次 /api/anime/purge');
  assert.equal(purgePosts[0].body.dir, s.dir);
  assert.equal(r.calls.posts.length, 1, '除 purge 外没有其它请求');
});

test('④ dialog.js：danger 确认框红色切换、关闭复位与普通确认', async () => {
  const els = {};
  ['confirmBox', 'confirmYes', 'confirmNo', 'confirmMsg'].forEach((id) => { els[id] = makeEl(id); });
  const calls = { motionEnter: 0, motionHide: 0, escPush: 0, escPop: 0 };

  const sandbox = {
    console, Promise, Array, Object, String, Number, Boolean, JSON, Error, RegExp, Math, Date, isNaN,
    document: {
      activeElement: null,
      getElementById(id) { return els[id] || null; },
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    $: (id) => els[id] || null,
    MHMOTION: {
      enter() { calls.motionEnter++; },
      hide() { calls.motionHide++; },
      leave() {},
    },
    MHESC: {
      push(fn, o) {
        calls.escPush++;
        return function () { calls.escPop++; };
      },
    },
    localStorage: { getItem() { return null; }, setItem() {} },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('core/dialog.js'), sandbox, { filename: 'core/dialog.js' });
  assert.equal(typeof sandbox.appConfirm, 'function', 'dialog.js 暴露 appConfirm');

  const yes = els.confirmYes;
  const no = els.confirmNo;

  // 危险确认
  const p1 = sandbox.appConfirm('危险操作', { danger: true });
  assert.equal(yes.classList.contains('danger'), true, 'danger 时按钮有 danger');
  assert.equal(yes.classList.contains('primary'), false, 'danger 时按钮无 primary');
  assert.equal(els.confirmMsg.innerHTML, '危险操作');
  assert.ok(typeof no.onclick === 'function', '取消按钮已绑定 onclick');

  no.onclick(); // 真实取消点击
  const r1 = await p1;
  assert.equal(r1, false, '点击取消 resolve(false)');
  assert.equal(yes.classList.contains('primary'), true, '关闭后复位 primary');
  assert.equal(yes.classList.contains('danger'), false, '关闭后移除 danger');
  assert.ok(calls.motionHide >= 1, '关闭时隐藏确认框');

  // 普通确认
  const p2 = sandbox.appConfirm('普通确认');
  assert.equal(yes.classList.contains('primary'), true);
  assert.equal(yes.classList.contains('danger'), false);
  assert.equal(els.confirmMsg.innerHTML, '普通确认');

  assert.equal(typeof yes.onclick, 'function', '确定按钮已绑定 onclick');
  yes.onclick();
  const r2 = await p2;
  assert.equal(r2, true, '点击确定 resolve(true)');
  assert.equal(yes.classList.contains('primary'), true);
  assert.equal(yes.classList.contains('danger'), false);
  assert.ok(calls.escPop >= 2, '每次关闭都弹出 Esc 栈');
});
