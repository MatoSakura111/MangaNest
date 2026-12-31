'use strict';
/* 行为测试：
   1) paint() 拍间脏检查：同快照第二拍零 textContent/innerHTML/属性/填充写入；
      首次绘制即使 seek/vol 的 max/value 与初始属性相同也必须调用 C.fill 初始化。
   2) dom-bind 的 pdHostCall 与 host 同引用，参数透传、成功 resolve、{ok:false} reject。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makePaintHarness() {
  const writes = { text: 0, html: 0, attr: 0 };
  const fillCalls = [];
  function makeEl(id, extra) {
    const attrs = Object.create(null);
    const el = {
      id,
      _text: '',
      _html: '',
      hidden: false,
      disabled: false,
      max: '100',
      value: '50',
      style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      setAttribute(k, v) { attrs[k] = String(v); writes.attr++; },
      get textContent() { return el._text; },
      set textContent(v) { el._text = String(v); writes.text++; },
      get innerHTML() { return el._html; },
      set innerHTML(v) { el._html = String(v); writes.html++; },
    };
    if (extra) Object.assign(el, extra);
    return el;
  }
  const els = {
    pdTitle: makeEl('pdTitle'), pdSub: makeEl('pdSub'),
    pdPlay: makeEl('pdPlay'), pdTime: makeEl('pdTime'),
    pdSeek: makeEl('pdSeek', { max: '1000', value: '500' }),
    pdVol: makeEl('pdVol', { value: '50' }),
    pdFull: makeEl('pdFull'), pdPrev: makeEl('pdPrev'), pdNext: makeEl('pdNext'),
    pdMute: makeEl('pdMute'), pdSubs: makeEl('pdSubs'), pdAudio: makeEl('pdAudio'),
    pdEnh: makeEl('pdEnh'), pdEnhLabel: makeEl('pdEnhLabel'),
    pdQueue: makeEl('pdQueue', { title: '已有' }),
    root: makeEl('root'),
  };
  const S = {
    open: true, root: els.root, queue: { index: 0, items: [] },
    optUntil: 0, optPos: -1, full: false, dragSeek: false,
    vAspect: -1, lastEnded: false, nearEndFired: false, lastTitle: '',
  };
  const C = {
    S, ICON: { play: '<svg>play</svg>', pause: '<svg>pause</svg>', vol: '<svg>vol</svg>',
      mute: '<svg>mute</svg>', full: '<svg>full</svg>', exit: '<svg>exit</svg>',
      prev: '<svg>prev</svg>', next: '<svg>next</svg>' },
    $: (id) => els[id] || null,
    VOL_SCALE: 2,
    sourceAspect: () => 16 / 9,
    queueHas: () => false,
    fmt: (v) => String(v),
    fill: (el) => { fillCalls.push(el.id); },
    tracks: () => [],
    modeLabel: (m) => String(m),
    host: () => Promise.resolve({ ok: true }),
    layoutOnce() {}, syncHole() {}, postJSON: () => Promise.resolve({ ok: true }),
    paintChaptersAndSkip() {}, paintNextCard() {}, maybeRestoreSeriesPrefs() {},
    paintQueueBtn() {}, paintDmChip() {},
    menuSig: () => '',
    fireInput() {},
    INPUT: { setPaused() { return {}; }, setDuration() {} },
    SRC: { paintSrcChip() {} },
    icon: (el, svg) => { el.innerHTML = svg; },
  };
  const sandbox = {
    console, Promise, Object, Array, String, Number, Math, Date, JSON,
    setTimeout() { return 0; }, clearTimeout() {}, requestAnimationFrame() { return 0; },
    document: { activeElement: null, addEventListener() {} },
    CustomEvent: function CustomEvent(name) { this.type = name; },
  };
  sandbox.window = sandbox;
  const tipCalls = [];
  sandbox.MHPD_PAINT_TIP = () => ({
    tickNow: () => 0,
    smoothText: (el, text) => { if (el && el.textContent !== text) el.textContent = text; },
    paintTip(on) { tipCalls.push(on === true); },
  });
  sandbox.MHPD_PAINT_PROGRESS = () => ({ reportProgress() {} });
  sandbox.MHPD_PAINT_ERR = () => ({ paintErrBar() { return ''; } });
  sandbox.MHPD_PAINT_OSD = () => ({ say() {}, osd() {}, osdOff() {} });
  sandbox.MHPD_PAINT_VOL = () => ({ sendVolNow() {}, pushVol() {}, volUI() {} });
  vm.createContext(sandbox);
  vm.runInContext(read('dedup-d1.js'), sandbox);
  vm.runInContext(read('player/paint.js'), sandbox);
  const P = sandbox.window.MHPD_PAINT(C);
  const snapshot = () => ({
    ok: true, phase: 'playing', kind: 'url', title: '测试片', pos: 500, duration: 1000,
    volume: 100, mute: false, sid: null, aid: null, tracks: [],
    frameMode: 'off', superRes: false, height: 1080, srActive: true, tier: 'm',
    ended: false, buffering: false, switching: false, alive: true, videoHeight: 1080,
  });
  return { P, els, writes, fillCalls, snapshot, tipCalls };
}

test('缓冲提示：buffering=true 时 phase 为 playing 或 buffering 都要弹，暂停不弹', () => {
  const h = makePaintHarness();
  const s = h.snapshot();
  h.P.paint(Object.assign({}, s, { buffering: true, phase: 'playing' }));
  assert.ok(h.tipCalls.length > 0 && h.tipCalls.every(Boolean),
    '播放中掉进缓冲必须弹三点提示，不能让人盯着静止画面以为死机');
  h.tipCalls.length = 0;
  h.P.paint(Object.assign({}, s, { buffering: true, phase: 'buffering' }));
  assert.ok(h.tipCalls.length > 0 && h.tipCalls.every(Boolean),
    '后端 phase 落到 buffering 时同样要弹提示');
  h.tipCalls.length = 0;
  h.P.paint(Object.assign({}, s, { buffering: false, phase: 'paused', pause: true }));
  assert.ok(h.tipCalls.every((on) => on === false), '暂停且未缓冲不得弹缓冲提示');
});

test('paint() 脏检查：同快照第二拍零写入，首次绘制必调 C.fill 初始化进度/音量', () => {
  const h = makePaintHarness();
  const s = h.snapshot();
  h.P.paint(s);
  assert.deepEqual(h.fillCalls, ['pdSeek', 'pdVol'],
    '首拍即使 max/value 与初始属性相同也必须调用 C.fill 初始化');
  assert.ok(h.writes.text > 0 && h.writes.html > 0, '首拍应有文本与图标写入');

  h.writes.text = 0; h.writes.html = 0; h.writes.attr = 0;
  h.P.paint(s);
  assert.equal(h.writes.text, 0, '第二拍未变文本 textContent 写入次数应为 0');
  assert.equal(h.writes.html, 0, '第二拍未变图标 innerHTML 写入次数应为 0');
  assert.equal(h.writes.attr, 0, '第二拍未变属性 setAttribute 写入次数应为 0');
  assert.deepEqual(h.fillCalls, ['pdSeek', 'pdVol'], '第二拍未变时不得重复调 C.fill');

  h.writes.text = 0; h.writes.html = 0; h.writes.attr = 0;
  h.P.paint(Object.assign({}, s, { phase: 'paused' }));
  assert.ok(h.writes.html >= 1, 'pause 翻转后播放按钮图标应重新写入 innerHTML');
  assert.equal(h.els.pdPlay.getAttribute('aria-label'), '播放', '暂停态 aria-label 应更新为 播放');
  assert.ok(h.writes.attr >= 1, '暂停态属性应有新写入');
});

test('pdHostCall：与 host 同引用、参数透传、成功 resolve、{ok:false} reject', async () => {
  const calls = [];
  const bridge = (name) => function () {
    const args = Array.prototype.slice.call(arguments);
    calls.push([name].concat(args));
    if (name === 'mh_test_fail') return Promise.resolve({ ok: false, error: 'boom' });
    return Promise.resolve({ ok: true, echo: args });
  };
  const sandbox = {
    console, Promise, Error, Object, Array, String, Number, Math, Date, JSON,
    document: { addEventListener() {}, getElementById() { return null; } },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('dedup-d1.js'), sandbox);
  vm.runInContext(read('player/dom-bind.js'), sandbox);
  const dom = sandbox.window.MHPD_DOM({
    S: {}, ICON: {}, $: () => null,
    A: { mh_test: bridge('mh_test'), mh_test_fail: bridge('mh_test_fail') },
    ANIM_MS: 0, VOL_SCALE: 2, DOTS: '',
  });
  assert.equal(typeof dom.pdHostCall, 'function');
  assert.equal(dom.pdHostCall, dom.host, 'C.pdHostCall 与 C.host 必须指向同一函数引用');
  const r = await dom.pdHostCall('mh_test', 1, 2);
  assert.deepEqual(calls[0], ['mh_test', 1, 2], '参数按原契约透传给底层 bridge');
  assert.equal(r.ok, true);
  assert.deepEqual(r.echo, [1, 2]);
  await assert.rejects(() => dom.pdHostCall('mh_test_fail', 'x'), /boom/);
  await assert.rejects(() => dom.pdHostCall('mh_missing'), /mh_missing/);
});
