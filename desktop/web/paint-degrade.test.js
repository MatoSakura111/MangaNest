'use strict';
/* 降档建议浮窗 D10：显示后不被单拍非 Bad 抖动拔掉，满 5 秒淡出或切档/切集才关闭。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

function harness() {
  let now = 0;
  let nextId = 1;
  const timeouts = new Map();
  const madeEls = [];
  const attached = [];
  function mkEl(tag) {
    const el = {
      tag, className: '', children: [], attrs: {}, style: {}, _cls: new Set(),
      classList: { add: (...c) => c.forEach((x) => el._cls.add(x)), contains: (c) => el._cls.has(c) },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return el.attrs[k] ?? null; },
      appendChild(c) { c.parentNode = el; el.children.push(c); if (!attached.includes(c)) attached.push(c); return c; },
      removeChild(c) { el.children = el.children.filter((x) => x !== c); const i = attached.indexOf(c); if (i >= 0) attached.splice(i, 1); c.parentNode = null; },
      querySelector(sel) { if (!el._qs) el._qs = {}; if (!el._qs[sel]) el._qs[sel] = mkEl('sub'); return el._qs[sel]; },
    };
    return el;
  }
  const ctx = {
    console,
    document: { body: mkEl('body'), createElement: (t) => { const e = mkEl(t); madeEls.push(e); return e; } },
    requestAnimationFrame: (fn) => fn(),
    setTimeout(fn, ms) { const id = nextId++; timeouts.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
  };
  ctx.window = ctx;
  ctx.MHPD_PAINT_TIP = () => ({ tickNow() {}, smoothText() {}, paintTip() {} });
  ctx.MHPD_PAINT_PROGRESS = () => ({ reportProgress() {} });
  ctx.MHPD_PAINT_ERR = () => ({ paintErrBar() {} });
  ctx.MHPD_PAINT_OSD = () => ({ say() {}, osd() {}, osdOff() {} });
  ctx.MHPD_PAINT_VOL = () => ({ sendVolNow() {}, pushVol() {}, volUI() {} });
  vm.createContext(ctx);
  vm.runInContext(read('dedup-d1.js'), ctx);
  vm.runInContext(read('player/paint.js'), ctx);
  const S = { root: mkEl('div') };
  const C = new Proxy({ S, ICON: {}, $: () => null, SRC: { paintSrcChip() {} }, sourceAspect: () => 1.777, queueHas: () => false, INPUT: { setPaused: () => true, setDuration: () => {} }, fireInput() {} }, {
    get(t, k) { return k in t ? t[k] : () => {}; },
  });
  const rawPaint = ctx.MHPD_PAINT(C);
  /* 只关心降档浮窗逻辑（paint 最前段）；下游子系统桩不全，抛错不影响前面已完成的断言。 */
  const api = { paint(s) { try { rawPaint.paint(s); } catch (e) { } } };
  function advance(ms) {
    const target = now + ms;
    while (true) {
      let pickId = null, pickAt = Infinity;
      for (const [id, r] of timeouts) if (r.at < pickAt) { pickAt = r.at; pickId = id; }
      if (pickId === null || pickAt > target) break;
      now = pickAt;
      const rec = timeouts.get(pickId);
      timeouts.delete(pickId);
      rec.fn();
    }
    now = target;
  }
  const popups = () => attached.filter((e) => e.className === 'pd-degrade-ask');
  const madeCount = () => madeEls.filter((e) => e.className === 'pd-degrade-ask').length;
  return { api, S, popups, madeCount, advance, timeouts };
}

test('degrade popup survives bad -> warn -> bad within 5s on same DOM node, then auto-dismisses at 5s', () => {
  const h = harness();
  const base = { file: 'ep1.mkv', frameMode: 'gpu', degradeAsk: { workH: 720, current: 1080, off: false } };
  h.api.paint({ ...base, health: 'bad' });
  assert.equal(h.popups().length, 1, 'bad 时弹出浮窗');
  const first = h.popups()[0];
  assert.equal(h.timeouts.size, 1, '创建时启动 5s 淡出定时器');

  h.advance(2000);
  h.api.paint({ ...base, health: 'warn', degradeAsk: undefined });
  assert.deepEqual(h.popups(), [first], 'warn 且无 degradeAsk 时仍是原 DOM 节点');
  assert.equal(h.timeouts.size, 1, '原 5s 定时器未被清掉重建');

  h.advance(2000);
  h.api.paint({ ...base, health: 'bad' });
  assert.deepEqual(h.popups(), [first], '再次 bad 仍复用同一节点');
  assert.equal(h.madeCount(), 1, '全程只创建过 1 个浮窗 DOM');
  assert.equal(h.S.degradeClosedFp, undefined, '未满 5s 未写入关闭指纹');

  h.advance(1100);
  assert.equal(h.popups().length, 0, '满 5 秒后浮窗自动关闭移除');
  assert.ok(h.S.degradeClosedFp, '5 秒淡出后记录关闭指纹防止同档立即重弹');
  assert.equal(h.timeouts.size, 0, '关闭后无残留定时器');
});

test('degrade popup closes early on frameMode off, episode switch, or ended', () => {
  for (const patch of [{ frameMode: 'off' }, { file: 'ep2.mkv' }, { ended: true }]) {
    const h = harness();
    h.api.paint({ file: 'ep1.mkv', frameMode: 'gpu', health: 'bad', degradeAsk: { workH: 720, current: 1080 } });
    assert.equal(h.popups().length, 1);
    h.advance(500);
    h.api.paint({ file: 'ep1.mkv', frameMode: 'gpu', health: 'bad', ...patch });
    assert.equal(h.popups().length, 0, `满足关闭条件 ${JSON.stringify(patch)} 时立即关闭`);
    assert.equal(h.timeouts.size, 0, '提前关闭同步清理定时器');
  }
});
