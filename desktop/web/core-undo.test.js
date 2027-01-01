'use strict';
/* MHUNDO（core/undo.js）行为回归：提示条渲染/倒计时/撤回/上拖关闭/defer 延迟执行/替换不丢任务/pagehide 落盘。
   另含 mirror.js「删除下载任务」接入点真函数验证：点删除不立即发请求，撤回取消，到期才发。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeTimers() {
  let now = 0;
  let nextId = 1;
  const map = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      map.set(id, { fn, at: now + (Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) { map.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let hit = null;
        for (const [id, t] of map) {
          if (t.at <= target && (!hit || t.at < hit.t.at)) hit = { id, t };
        }
        if (!hit) break;
        map.delete(hit.id);
        now = hit.t.at;
        hit.t.fn();
      }
      now = target;
    },
    pending() { return map.size; }
  };
}

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    type: '',
    hidden: false,
    style: {},
    attrs: {},
    children: [],
    parentNode: null,
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] != null ? this.attrs[k] : null; },
    appendChild(child) {
      if (child.parentNode && child.parentNode.removeChild) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    dispatch(type, ev) {
      ev = ev || {};
      if (!ev.target) ev.target = this;
      if (!ev.preventDefault) ev.preventDefault = function () { };
      if (!ev.stopPropagation) ev.stopPropagation = function () { };
      (this.listeners[type] || []).slice().forEach((fn) => fn(ev));
    },
    closest(sel) {
      if (sel === 'button') return this.tagName === 'BUTTON' ? this : null;
      return null;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll() { return []; }
  };
  const classList = {
    _arr() { return String(el.className || '').split(/\s+/).filter(Boolean); },
    _set(a) { el.className = a.join(' '); },
    add() { const a = this._arr(); for (const c of arguments) if (a.indexOf(c) < 0) a.push(c); this._set(a); },
    remove() { const rm = Array.prototype.slice.call(arguments); this._set(this._arr().filter((c) => rm.indexOf(c) < 0)); },
    contains(c) { return this._arr().indexOf(c) >= 0; },
    toggle(c, force) {
      const has = this.contains(c);
      const want = force === undefined ? !has : !!force;
      if (want && !has) this.add(c); else if (!want && has) this.remove(c);
      return want;
    }
  };
  el.classList = classList;
  return el;
}

function walk(el, fn) {
  if (!el) return;
  fn(el);
  (el.children || []).forEach((c) => walk(c, fn));
}

function findClass(root, cls) {
  let hit = null;
  walk(root, (el) => {
    if (!hit && String(el.className || '').split(/\s+/).indexOf(cls) >= 0) hit = el;
  });
  return hit;
}

function makeDoc() {
  const body = makeEl('body');
  const listeners = {};
  return {
    body,
    hidden: true,
    createElement(tag) { return makeEl(tag); },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    emit(type) { (listeners[type] || []).slice().forEach((fn) => fn({ type })); },
    getElementById() { return null; }
  };
}

function loadUndo(clock) {
  const timers = makeTimers();
  const document = makeDoc();
  const winHandlers = {};
  const toasts = [];
  const c = clock || { t: 0 };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, isFinite,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document,
    performance: { now() { return c.t; } },
    toast(msg) { toasts.push(String(msg)); }
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = function (ev, fn) {
    (winHandlers[ev] || (winHandlers[ev] = [])).push(fn);
  };
  vm.createContext(sandbox);
  vm.runInContext(read('core/undo.js'), sandbox);
  return { sandbox, undo: sandbox.MHUNDO, body: document.body, document, timers, winHandlers, toasts, clock: c };
}

test('push：渲染胶囊（环形倒计时/文案/图标/撤回/分隔线/×），6 秒后自动消失且不执行 undo', () => {
  const { undo, body, timers } = loadUndo();
  let calls = 0;
  undo.push({ msg: '已移除《XX》', undo() { calls++; } });
  const host = body.children[0];
  assert.equal(host.className, 'mhundo-host');
  const el = host.children[0];
  assert.ok(el, '提示条应挂载');
  assert.equal(findClass(el, 'mhundo-msg').textContent, '已移除《XX》');
  assert.equal(findClass(el, 'mhundo-undo').textContent, '撤回');
  assert.ok(findClass(el, 'mhundo-x'), '应有 × 关闭按钮');
  const ringFg = findClass(el, 'mhundo-ring-fg');
  assert.ok(ringFg, '应有环形倒计时前景');
  assert.ok(findClass(el, 'mhundo-ring-bg'), '应有环形倒计时底轨');
  assert.ok(findClass(el, 'mhundo-ic'), '应有 Lucide 线性状态图标');
  assert.ok(findClass(el, 'mhundo-sep'), '撤回与 × 之间应有细竖分隔线');
  assert.ok(findClass(findClass(el, 'mhundo-x'), 'mhundo-ic'), '× 应使用线性图标');
  assert.equal(ringFg.style.animationDuration, '6000ms', '倒计时环时长对应 6 秒');
  assert.equal(findClass(el, 'mhundo-prog'), null, '已取消底部进度条，进度收进环形');
  timers.advance(5999);
  assert.equal(host.children.length, 1, '6 秒前不应消失');
  assert.equal(calls, 0);
  timers.advance(1);
  assert.equal(host.children.length, 0, '6 秒到自动消失');
  assert.equal(calls, 0, '自动消失不应执行 undo');
});

test('倒计时环：duration 同步、暂停/恢复与 document.hidden 暂停环、分组重排重置环', () => {
  const h = loadUndo();
  const { undo, body, timers, document } = h;
  undo.push({ msg: '长任务', undo() { }, duration: 4000 });
  let el = body.children[0].children[0];
  let ring = findClass(el, 'mhundo-ring-fg');
  assert.equal(ring.style.animationDuration, '4000ms', '环时长跟随 duration');
  el.__mhUndoPause(true);
  assert.equal(ring.style.animationPlayState, 'paused', '暂停时环冻结');
  el.__mhUndoPause(false);
  assert.equal(ring.style.animationPlayState, 'running', '恢复时环继续');
  document.hidden = true;
  document.emit('visibilitychange');
  assert.equal(ring.style.animationPlayState, 'paused', '隐藏窗口暂停环');
  document.hidden = false;
  document.emit('visibilitychange');
  assert.equal(ring.style.animationPlayState, 'running', '回到前台继续环');
  timers.advance(4000);
  assert.equal(body.children[0].children.length, 0, '环走完自动收起');

  undo.push({ msg: '批量 1', undo() { }, group: 'g', duration: 3000 });
  undo.push({ msg: '批量 2', undo() { }, group: 'g', duration: 5000 });
  el = body.children[0].children[0];
  ring = findClass(el, 'mhundo-ring-fg');
  assert.equal(findClass(el, 'mhundo-msg').textContent, '批量 2');
  assert.equal(ring.style.animationDuration, '5000ms', '分组连发按新时长重置环');
  timers.advance(5000);
  assert.equal(body.children[0].children.length, 0);
});

test('push：点「撤回」执行 undo 并关闭', () => {
  const { undo, body, timers } = loadUndo();
  let calls = 0;
  undo.push({ msg: '已删除分类「测试」', undo() { calls++; } });
  const el = body.children[0].children[0];
  findClass(el, 'mhundo-undo').dispatch('click');
  assert.equal(calls, 1, '点撤回应调用 undo');
  assert.equal(body.children[0].children.length, 0, '提示条应关闭');
  timers.advance(10000);
  assert.equal(calls, 1, '关闭后定时器不应再触发');
});

test('push：向上拖动 >=36px 松手关闭，向下/水平小位移不动不关闭', () => {
  const { undo, body, timers } = loadUndo();
  undo.push({ msg: '可拖动', undo() { } });
  let el = body.children[0].children[0];
  el.dispatch('pointerdown', { pointerId: 1, clientX: 100, clientY: 200 });
  el.dispatch('pointermove', { pointerId: 1, clientX: 100, clientY: 164 });
  assert.ok(String(el.style.transform).indexOf('-36px') >= 0, '应跟手上移');
  assert.ok(Number(el.style.opacity) < 1, '拖动应带透明度变化');
  assert.ok(el.classList.contains('mhundo-drag'), '拖动中应加 .mhundo-drag');
  el.dispatch('pointerup', { pointerId: 1, clientX: 100, clientY: 164 });
  assert.equal(body.children[0].children.length, 0, '上拖 36px 松手应关闭');

  undo.push({ msg: '小拖不关', undo() { } });
  el = body.children[0].children[0];
  el.dispatch('pointerdown', { pointerId: 2, clientX: 100, clientY: 200 });
  el.dispatch('pointermove', { pointerId: 2, clientX: 100, clientY: 205 });
  assert.ok(!el.style.transform, '小于 6px 的位移不进入拖动');
  el.dispatch('pointerup', { pointerId: 2, clientX: 100, clientY: 205 });
  assert.equal(body.children[0].children.length, 1, '小幅下拖不应关闭');

  el.dispatch('pointerdown', { pointerId: 3, clientX: 100, clientY: 200 });
  el.dispatch('pointermove', { pointerId: 3, clientX: 80, clientY: 200 });
  el.dispatch('pointerup', { pointerId: 3, clientX: 80, clientY: 200 });
  assert.equal(body.children[0].children.length, 1, '小幅度水平拖动不应关闭');
  assert.equal(el.classList.contains('mhundo-drag'), false, '归位后应移除 .mhundo-drag');
  assert.equal(el.style.transform, '', '归位后应清空内联 transform');
  timers.advance(6000);
  assert.equal(body.children[0].children.length, 0);
});

test('push：横滑 >=60px 松手关闭撤回条', () => {
  const { undo, body } = loadUndo();
  undo.push({ msg: '可横滑', undo() { } });
  const el = body.children[0].children[0];
  el.dispatch('pointerdown', { pointerId: 6, clientX: 140, clientY: 200 });
  el.dispatch('pointermove', { pointerId: 6, clientX: 60, clientY: 200 });
  assert.ok(String(el.style.transform).indexOf('-80px') >= 0, '应跟手横移');
  el.dispatch('pointerup', { pointerId: 6, clientX: 60, clientY: 200 });
  assert.equal(body.children[0].children.length, 0, '横滑 80px 松手应关闭');
});

test('push：横滑 20px 慢速松手未达阈值 → 不关闭、移除拖动类并归位', () => {
  const h = loadUndo();
  const { undo, body } = h;
  undo.push({ msg: '慢横滑', undo() { } });
  const el = body.children[0].children[0];
  el.dispatch('pointerdown', { pointerId: 5, clientX: 100, clientY: 200 });
  h.clock.t = 500; // 500ms 内横移 20px → 速度极低
  el.dispatch('pointermove', { pointerId: 5, clientX: 80, clientY: 200 });
  assert.ok(el.classList.contains('mhundo-drag'), '拖动中应加 .mhundo-drag');
  el.dispatch('pointerup', { pointerId: 5, clientX: 80, clientY: 200 });
  assert.equal(body.children[0].children.length, 1, '20px 慢速横滑不应关闭');
  assert.equal(el.classList.contains('mhundo-drag'), false, '归位后应移除 .mhundo-drag');
  assert.equal(el.style.transform, '', '归位后应清空内联 transform');
});

test('push：快速轻甩（30ms 横移 25px）→ 触发关闭', () => {
  const h = loadUndo();
  const { undo, body } = h;
  undo.push({ msg: '轻甩', undo() { } });
  const el = body.children[0].children[0];
  el.dispatch('pointerdown', { pointerId: 7, clientX: 100, clientY: 200 });
  h.clock.t = 30; // 30ms 后横移 25px → vx ≈ 0.83 px/ms
  el.dispatch('pointermove', { pointerId: 7, clientX: 125, clientY: 200 });
  el.dispatch('pointerup', { pointerId: 7, clientX: 125, clientY: 200 });
  assert.equal(body.children[0].children.length, 0, '快速轻甩应关闭');
});

test('push：点在「撤回」按钮上的 pointerdown/up 不进入拖拽，正常执行撤销', () => {
  const { undo, body } = loadUndo();
  let calls = 0;
  undo.push({ msg: '点按钮', undo() { calls++; } });
  const el = body.children[0].children[0];
  const btn = findClass(el, 'mhundo-undo');
  el.dispatch('pointerdown', { pointerId: 9, clientX: 100, clientY: 200, target: btn });
  el.dispatch('pointermove', { pointerId: 9, clientX: 200, clientY: 200, target: btn });
  el.dispatch('pointerup', { pointerId: 9, clientX: 200, clientY: 200, target: btn });
  assert.equal(body.children[0].children.length, 1, '点按钮不应启动拖拽关闭');
  btn.dispatch('click');
  assert.equal(calls, 1, '正常点击撤回应执行 undo');
});

test('defer：倒计时前不执行，到期才 run；副文案统一显示「6 秒后执行」', () => {
  const { undo, body, timers } = loadUndo();
  let runs = 0;
  const h = undo.defer({ msg: '已删除分类「测试」', run() { runs++; } });
  assert.ok(h && typeof h.cancel === 'function', '应返回句柄 { cancel() }');
  const el = body.children[0].children[0];
  assert.equal(findClass(el, 'mhundo-msg').textContent, '已删除分类「测试」');
  assert.equal(findClass(el, 'mhundo-sub').textContent, '6 秒后执行');
  assert.equal(runs, 0, '调用后立即返回，不应立刻执行');
  timers.advance(5999);
  assert.equal(runs, 0, '未到期不执行');
  timers.advance(1);
  assert.equal(runs, 1, '到期执行一次');
  assert.equal(body.children[0].children.length, 0, '到期后提示条收起');
});

test('defer：点「撤回」取消并调 cancel()，run 永不执行；句柄 cancel 同样生效', () => {
  const { undo, body, timers } = loadUndo();
  let runs = 0, cancels = 0;
  undo.defer({
    msg: '已移除《A》',
    run() { runs++; },
    cancel() { cancels++; }
  });
  findClass(body.children[0].children[0], 'mhundo-undo').dispatch('click');
  assert.equal(cancels, 1, '点撤回应调用 cancel');
  assert.equal(runs, 0);
  assert.equal(body.children[0].children.length, 0);
  timers.advance(10000);
  assert.equal(runs, 0, '撤回后到期也不执行');

  let runs2 = 0, cancels2 = 0;
  const h2 = undo.defer({ msg: '已移除《B》', run() { runs2++; }, cancel() { cancels2++; } });
  h2.cancel();
  assert.equal(cancels2, 1);
  timers.advance(10000);
  assert.equal(runs2, 0);
});

test('defer：× / 上拖只收起提示，任务仍照常到期执行（提示被替换也不丢）', () => {
  const { undo, body, timers } = loadUndo();
  let runs = 0;
  undo.defer({ msg: '任务1', run() { runs++; } });
  findClass(body.children[0].children[0], 'mhundo-x').dispatch('click');
  assert.equal(body.children[0].children.length, 0, '× 收起提示');
  timers.advance(6000);
  assert.equal(runs, 1, '× 不取消任务');

  let runs2 = 0;
  undo.defer({ msg: '任务2', run() { runs2++; } });
  const el2 = body.children[0].children[0];
  el2.dispatch('pointerdown', { pointerId: 1, clientY: 200 });
  el2.dispatch('pointermove', { pointerId: 1, clientY: 150 });
  el2.dispatch('pointerup', { pointerId: 1, clientY: 150 });
  assert.equal(body.children[0].children.length, 0);
  timers.advance(6000);
  assert.equal(runs2, 1, '上拖收起不取消任务');

  const order = [];
  undo.defer({ msg: '旧任务', duration: 6000, run() { order.push('old'); } });
  timers.advance(2000);
  undo.defer({ msg: '新任务', duration: 6000, run() { order.push('new'); } });
  assert.equal(body.children[0].children.length, 1);
  assert.equal(findClass(body.children[0].children[0], 'mhundo-msg').textContent, '新任务', '新条替换旧条');
  timers.advance(4000);
  assert.deepEqual(order, ['old'], '旧任务到期仍执行，不因提示被替换丢失');
  timers.advance(2000);
  assert.deepEqual(order, ['old', 'new']);
});

test('pagehide / beforeunload：立即 flush 所有未到期 defer 任务，且不重复执行', () => {
  const { undo, body, timers, winHandlers } = loadUndo();
  const ran = [];
  undo.defer({ msg: 'A', run() { ran.push('A'); } });
  undo.defer({ msg: 'B', run() { ran.push('B'); } });
  assert.equal(ran.length, 0);
  assert.ok(winHandlers.pagehide && winHandlers.pagehide.length, '应挂 pagehide');
  winHandlers.pagehide.forEach((fn) => fn({}));
  assert.deepEqual(ran.sort(), ['A', 'B'], 'pagehide 立即落盘所有任务');
  assert.equal(body.children[0].children.length, 0);
  timers.advance(10000);
  assert.deepEqual(ran.sort(), ['A', 'B'], '定时器已清，不会重复执行');

  const ran2 = [];
  undo.defer({ msg: 'C', run() { ran2.push('C'); } });
  winHandlers.beforeunload.forEach((fn) => fn({}));
  assert.deepEqual(ran2, ['C'], 'beforeunload 同样 flush');
});

test('兼容旧调用：label/ttl 别名与 has()/undoLatest()（Ctrl+Z）', () => {
  const { undo, body, timers } = loadUndo();
  let calls = 0;
  undo.push({ label: '已移出 2 本', ttl: 4000, undo() { calls++; } });
  assert.equal(findClass(body.children[0].children[0], 'mhundo-msg').textContent, '已移出 2 本');
  assert.equal(undo.has(), true);
  undo.undoLatest();
  assert.equal(calls, 1, 'undoLatest 应触发最近一条撤回');
  assert.equal(undo.has(), false);
  timers.advance(5000);
});

test('接入点 mirror.js：点删除任务走 defer，不立即发请求；撤回取消；到期才发 remove', async () => {
  const timers = makeTimers();
  const document = makeDoc();
  document.body.dataset = { tab: 'anime' };
  const posted = [];
  const toasts = [];
  const dlBox = makeEl('div');
  dlBox.id = 'dlBox';
  dlBox.innerHTML = '';
  const handlers = {};
  const sandbox = {
    console, Promise, Object, Array, String, Number, Boolean, Math, JSON, isFinite, parseFloat, Set,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval() { return 1; },
    clearInterval() { },
    document,
    esc: (s) => String(s == null ? '' : s),
    fmtBytes: (n) => String(Number(n) || 0) + 'B',
    toast: (m) => { toasts.push(String(m)); },
    post: async (url, body) => { posted.push({ url, body }); return { ok: true }; },
    appConfirm: async () => true,
    queueItems: [],
    MHDL: { items: [], running: false },
    ANIDL: {
      items: [{ hash: 'h1', name: '番A', state: 'live', progress: 0.3, done: false, speed: 1024, size: 1000, left: 700, engine: 'librqbit' }],
      poll() { }
    }
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = function (ev, fn) { (handlers[ev] || (handlers[ev] = [])).push(fn); };
  document.addEventListener = function () { };
  vm.createContext(sandbox);
  vm.runInContext(read('core/undo.js'), sandbox);
  vm.runInContext(read('ui-empty.js'), sandbox);
  vm.runInContext(read('queue-ui/downloads.js'), sandbox);
  const C = {
    $: (id) => (id === 'dlAnimeList' ? dlBox : null),
    root: dlBox
  };
  sandbox.MHQ_DOWNLOADS(C);

  const btn = {
    disabled: false,
    getAttribute: (k) => (k === 'data-btdel' ? 'h1' : null)
  };
  const clickDel = () => {
    dlBox.dispatch('click', {
      target: { closest: (sel) => (sel === '[data-btdel]' ? btn : null) },
      preventDefault() { },
      stopPropagation() { }
    });
  };

  clickDel();
  assert.equal(posted.length, 0, '点删除后 6 秒内不得发请求');
  const host = document.body.children.find((c) => c.className === 'mhundo-host');
  assert.ok(host && host.children.length === 1, '应出现撤回提示条');
  assert.equal(findClass(host, 'mhundo-msg').textContent, '已删除下载任务《番A》');
  assert.ok(findClass(host, 'mhundo-sub').textContent.includes('秒后执行'));
  assert.equal(dlBox.innerHTML.includes('番A'), false, '界面先移除该任务行');

  findClass(host, 'mhundo-undo').dispatch('click');
  assert.equal(posted.length, 0, '撤回后不发删除请求');
  timers.advance(10000);
  assert.equal(posted.length, 0, '撤回后到期也不发请求');
  assert.equal(dlBox.innerHTML.includes('番A'), true, '撤回后界面条目恢复');

  clickDel();
  timers.advance(6000);
  await new Promise((r) => setImmediate(r));
  assert.equal(posted.length, 1, '到期才发删除请求');
  assert.equal(posted[0].url, '/api/anime/task/remove');
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0].body)), { hash: 'h1', files: true });
});

test('body 标记：撤回条在屏时 body 挂 .mhundo-on，关闭后移除（供 toast 同列堆叠避让）', () => {
  const { undo, body, timers } = loadUndo();
  assert.equal(body.classList.contains('mhundo-on'), false, '初始无标记');
  undo.push({ msg: '标记测试', undo() { } });
  assert.equal(body.classList.contains('mhundo-on'), true, '显示时挂标记');
  timers.advance(6000);
  assert.equal(body.classList.contains('mhundo-on'), false, '自动收起后移除标记');

  undo.defer({ msg: '延迟标记', run() { }, duration: 3000 });
  assert.equal(body.classList.contains('mhundo-on'), true, 'defer 显示同样挂标记');
  findClass(body.children[0].children[0], 'mhundo-x').dispatch('click');
  assert.equal(body.classList.contains('mhundo-on'), false, '× 收起后移除标记');
});
