'use strict';
/* FIX-ONLINE-WEB：在线番加载中返回（close）取消在途请求并作废旧会话；
   加载中 close 后重开新番，旧 open 晚到不覆盖新会话；正常起播不受影响。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function deferred() {
  let resolve, reject;
  const p = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { p, resolve, reject };
}
const flush = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function harness(opts = {}) {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  const toasts = [];
  const asked = [];
  const events = { paint: 0, beginMediaSwitch: 0, setOnsrc: [], kickTick: 0, clearFail: 0 };
  let openN = 0;
  let playPlan = opts.playPlan || ((b) => Promise.resolve(
    b.probeOnly ? { ok: true, probe: true, height: 1080, line: b.line } : { ok: true, token: 'tk-' + b.sid, ads: null }
  ));
  let openPlan = opts.openPlan || (() => Promise.resolve({ ok: true, embedded: true }));

  function mkEl() {
    return {
      className: '', textContent: '', innerHTML: '', hidden: false, isConnected: true,
      classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}, appendChild() {},
    };
  }

  function post(url, body, postOpts) {
    calls.push({
      url,
      body: body ? JSON.parse(JSON.stringify(body)) : body,
      opts: postOpts || null,
    });
    if (url === '/api/anime/onsrc/warm') return Promise.resolve({ ok: true });
    if (url === '/api/anime/onsrc/play') return Promise.resolve(playPlan(body));
    if (url === '/api/anime/onsrc/open') return Promise.resolve(openPlan(body, ++openN));
    if (url === '/api/anime/onsrc/auto') return Promise.resolve({ ok: false, error: '没有可用的源', code: 'all_failed' });
    if (url === '/api/anime/progress') return Promise.resolve({ ok: true });
    return Promise.resolve({ ok: true });
  }

  function onsrcPickLine(st, ep, want, tried) {
    tried = tried || {};
    const has = (L) => (L.eps || []).some((e) => e.no === ep) && !tried[L.line];
    const byNo = (ln) => st.lines.filter((x) => x.line === ln)[0];
    if (want) { const w = byNo(want); if (w && has(w)) return w; }
    const cur = byNo(st.cur);
    const cands = st.lines.filter(has);
    if (cur && has(cur)) return cur;
    return cands[0] || cur;
  }

  const ctx = {
    console, AbortController,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) }); return id; },
    clearTimeout(id) { timers.delete(id); },
    Date: class extends Date { static now() { return now; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    document: { body: mkEl(), getElementById: () => null, createElement: () => mkEl(), querySelectorAll: () => [] },
    addEventListener() { }, dispatchEvent() { },
  };
  ctx.window = ctx;
  let playerOpen = false;
  ctx.MHPLAYER = {
    ensure: () => { playerOpen = true; return Promise.resolve(); },
    clearFail() { events.clearFail++; },
    setOnsrc(ctxArg) { events.setOnsrc.push(ctxArg || {}); },
    kickTick() { events.kickTick++; },
    watchFail() { }, say() { },
    isOpen: () => playerOpen,
    showErr() { }, setQueue() { }, setSrcPending() { },
    close() {
      playerOpen = false;
      if (typeof ctx.MH_ONSRC_CANCEL === 'function') ctx.MH_ONSRC_CANCEL();
      return Promise.resolve();
    },
    beginMediaSwitch() { events.beginMediaSwitch++; },
  };

  const OS = {
    api: (url) => url === '/api/anime/onsrc/sources'
      ? Promise.resolve({ sources: [{ id: 'src1', label: '源一', order: 1 }] })
      : Promise.resolve({ ok: true }),
    post, toast: (m) => toasts.push(m),
    onsrcPaintLines() { events.paint++; }, onsrcPickLine,
    onsrcAskSwitch: (o, st, ep, why) => asked.push(why),
    osProbeOf: () => ({}), osProbeDrop() { },
    osFacts: () => '', osEpN() { }, rebuildEps() { },
    PLAY_TIMING: { probeSettleMs: 20, probeTotalMs: 60, probeClientMs: 100, retryGapMs: 5, relayRounds: 1, relayBudgetMs: 100, relayGapMs: 0 },
  };
  vm.createContext(ctx);
  vm.runInContext(read('anime-onsrc-switch.js'), ctx);
  vm.runInContext(read('onsrc/play.js'), ctx);
  const mod = ctx.MH_ONSRC_PLAY(OS);

  const ui = {
    msgEl: mkEl(), epEl: mkEl(), wrap: { isConnected: true, querySelector: () => null },
    factsEl: null, epN: null, descBox: null, descEl: null,
  };
  const btn = () => ({
    classList: { contains: () => false, add() {}, remove() {} },
    isConnected: true, querySelector: () => null,
  });
  function makeSt(o = {}) {
    const lines = o.lines || [{ line: 1, eps: [{ no: 1 }, { no: 2 }] }];
    return {
      lines, cur: 1, ep: 1, probe: {}, picked: false, halted: false,
      eps: [{ no: 1 }, { no: 2 }], src: 'src1', last: 0,
    };
  }
  function makeO(o = {}) {
    return {
      sid: o.sid || 's1', title: o.title || '测试番', source: 'src1', src: 'src1',
      srcLabel: '源一', year: '2026', subject: 'sub', eps: [],
    };
  }
  return {
    mod, ctx, ui, btn, calls, toasts, asked, events, makeSt, makeO,
    playCalls: () => calls.filter((c) => c.url === '/api/anime/onsrc/play'),
    openCalls: () => calls.filter((c) => c.url === '/api/anime/onsrc/open'),
    progressCalls: () => calls.filter((c) => c.url === '/api/anime/progress'),
  };
}

test('① open 在途时 close：AbortSignal 被 abort，旧 resolve 不调用任何 host/UI/播放函数', async () => {
  const dOpen = deferred();
  const h = harness({ openPlan: () => dOpen.p });
  const st = h.makeSt(), o = h.makeO();
  h.mod.onsrcPlayEp(h.ui, o, st, 1, h.btn(), 1);
  await flush(12);
  assert.equal(h.openCalls().length, 1, '进入在途 /open');
  const oc = h.openCalls()[0];
  assert.ok(oc.opts && oc.opts.signal, '/open 请求带 AbortSignal');
  assert.equal(oc.opts.signal.aborted, false, '关闭前未 abort');

  h.ctx.MHPLAYER.close();
  assert.equal(oc.opts.signal.aborted, true, 'close() 必须 abort 在途 open 请求');

  /* 旧请求晚到成功：所有回调必须被会话 token 丢弃 */
  dOpen.resolve({ ok: true, embedded: true });
  await flush(12);
  assert.equal(h.events.beginMediaSwitch, 0, '旧会话不调 beginMediaSwitch');
  assert.equal(h.events.setOnsrc.length, 0, '旧会话不调 setOnsrc');
  assert.equal(h.events.kickTick, 0, '旧会话不调 kickTick');
  assert.equal(h.events.paint, 0, '旧会话不改 UI 线路绘制');
  assert.equal(h.progressCalls().length, 0, '旧会话不写进度');
  assert.equal(h.toasts.length, 0, '旧会话不弹 toast');
  assert.equal(h.asked.length, 0, '旧会话不弹换源浮窗');
  assert.equal(st.started, false, '旧会话不标已起播');
  assert.equal(st.last, 0, '旧会话不写 last');
  assert.ok(!/正在播/.test(h.ui.msgEl.textContent), '旧会话不写正在播文案');
  assert.equal(h.openCalls().length, 1, '旧会话不再发 /open');
});

test('①b 在途请求被 abort 后抛 AbortError：静默丢弃，不弹错误提示', async () => {
  const dPlay = deferred();
  const h = harness({
    playPlan: (b) => (b.probeOnly ? Promise.resolve({ ok: true, probe: true, height: 1080 }) : dPlay.p),
  });
  const st = h.makeSt(), o = h.makeO();
  h.mod.onsrcPlayEp(h.ui, o, st, 1, h.btn(), 1);
  await flush(12);
  assert.equal(h.playCalls().length, 1);
  const sig = h.playCalls()[0].opts && h.playCalls()[0].opts.signal;
  assert.ok(sig, '/play 请求带 AbortSignal');
  h.ctx.MHPLAYER.close();
  assert.equal(sig.aborted, true);
  const ae = new Error('aborted');
  ae.name = 'AbortError';
  dPlay.reject(ae);
  await flush(12);
  assert.equal(h.toasts.length, 0, 'AbortError 不弹 toast');
  assert.equal(h.asked.length, 0, 'AbortError 不弹换源浮窗');
  assert.notEqual(h.ui.msgEl.className, 'osmsgtxt bad', '不写失败状态条');
  assert.equal(h.openCalls().length, 0, '不继续 /open');
});

test('② 加载中 close 后重开新番：旧 open 晚到不覆盖新会话，新会话正常起播', async () => {
  const dOld = deferred(), dNew = deferred();
  const h = harness({
    playPlan: (b) => Promise.resolve({ ok: true, token: 'tk-' + b.sid, ads: null }),
    openPlan: (b, n) => (n === 1 ? dOld.p : dNew.p),
  });
  const st1 = h.makeSt(), o1 = h.makeO({ sid: 's1', title: '旧番' });
  h.mod.onsrcPlayEp(h.ui, o1, st1, 1, h.btn(), 1);
  await flush(12);
  assert.equal(h.openCalls().length, 1);
  const oldSig = h.openCalls()[0].opts.signal;
  assert.ok(oldSig);
  h.ctx.MHPLAYER.close();
  assert.equal(oldSig.aborted, true, '旧会话 open 被 abort');

  /* 返回后点继续播放/重开新番：新会话 */
  const st2 = h.makeSt(), o2 = h.makeO({ sid: 's2', title: '新番' });
  h.mod.onsrcPlayEp(h.ui, o2, st2, 1, h.btn(), 1);
  await flush(12);
  assert.equal(h.openCalls().length, 2, '新会话发新的 /open');
  const newSig = h.openCalls()[1].opts.signal;
  assert.ok(newSig);
  assert.notEqual(newSig, oldSig, '新会话独立 signal');
  assert.equal(newSig.aborted, false, '新会话 signal 未被旧会话干扰');

  /* 旧 open 晚到：不得覆盖新会话状态/标题/UI */
  dOld.resolve({ ok: true, embedded: true });
  await flush(12);
  assert.equal(st1.last, 0, '旧会话状态不落地');
  assert.equal(st2.last, 0, '旧响应不写新会话 last');
  assert.equal(st2.started, false, '旧响应不标新会话 started');
  assert.equal(h.events.setOnsrc.length, 0, '旧响应不覆盖 setOnsrc');
  assert.equal(h.events.beginMediaSwitch, 0, '旧响应不切新会话媒体');
  assert.equal(h.progressCalls().length, 0, '旧响应不写进度');
  assert.equal(h.openCalls().length, 2, '旧响应不再发 /open');

  /* 新会话自己返回：正常起播 */
  dNew.resolve({ ok: true, embedded: true });
  await flush(12);
  assert.equal(st2.last, 1, '新会话 last=1');
  assert.equal(st2.started, true, '新会话已起播');
  assert.equal(h.events.setOnsrc.length, 1, '新会话 setOnsrc 一次');
  assert.match(String(h.events.setOnsrc[0].title || ''), /新番/, '标题为新番');
  assert.match(h.ui.msgEl.textContent, /正在播/, '新会话显示正在播');
  assert.equal(h.progressCalls().length, 1, '新会话写一次进度');
});

test('③ 正常 open 仍工作：/open 成功并驱动 setOnsrc/进度/文案', async () => {
  const h = harness({
    openPlan: () => Promise.resolve({ ok: true, embedded: false, used: '本机播放器' }),
  });
  const st = h.makeSt(), o = h.makeO();
  h.mod.onsrcPlayEp(h.ui, o, st, 1, h.btn(), 1);
  await flush(12);
  assert.equal(h.openCalls().length, 1, '正常发 /open');
  const sig = h.openCalls()[0].opts.signal;
  assert.ok(sig && sig.aborted === false, '正常请求 signal 未 abort');
  assert.equal(st.started, true, '已起播');
  assert.equal(st.last, 1, 'last=1');
  assert.equal(h.events.setOnsrc.length, 1, 'setOnsrc 调用一次');
  assert.equal(h.events.kickTick, 1, 'kickTick 调用一次');
  assert.equal(h.progressCalls().length, 1, '写一次进度');
  assert.match(h.ui.msgEl.textContent, /正在播/, '显示正在播');
  assert.equal(h.toasts.length, 1, '正常起播弹一次 toast');
});
