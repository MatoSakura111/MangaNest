'use strict';
/* W4 起播编排：代际防串台 + 受控并行预解析选线 + 起播期五源自动接力。
   用假定时器 + 可控 Promise 驱动真实 play.js / anime-onsrc-switch.js，单测总耗时 < 2s。 */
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
  let now = opts.now || 1000;
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  const toasts = [];
  const asked = [];
  const warmPosts = [];
  const hostWarm = [];
  let autoPlan = opts.autoPlan || null;
  let playPlan = opts.playPlan || null;

  function mkEl() {
    const el = {
      className: '', textContent: '', innerHTML: '', hidden: false, isConnected: true,
      classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
      querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {}, appendChild() {},
    };
    return el;
  }

  function post(url, body) {
    calls.push({ url, body: body ? JSON.parse(JSON.stringify(body)) : body });
    if (url === '/api/anime/onsrc/warm') { warmPosts.push(body); return Promise.resolve({ ok: true }); }
    if (url === '/api/anime/onsrc/play') return playPlan(body);
    if (url === '/api/anime/onsrc/auto') return autoPlan(body, calls.filter((c) => c.url === url).length);
    if (url === '/api/anime/onsrc/open') return Promise.resolve({ ok: true, embedded: true });
    if (url === '/api/anime/progress') return Promise.resolve({ ok: true });
    return Promise.resolve({ ok: true });
  }
  if (!playPlan) {
    playPlan = (b) => Promise.resolve(b.probeOnly
      ? { ok: true, probe: true, height: 1080, line: b.line }
      : { ok: true, token: 'tk-1', url: 'http://x', ads: null });
  }
  if (!autoPlan) {
    autoPlan = () => Promise.resolve({ ok: false, error: '没有可用的源', code: 'all_failed' });
  }

  function onsrcPickLine(st, ep, want, tried) {
    tried = tried || {};
    const has = (L) => (L.eps || []).some((e) => e.no === ep) && !tried[L.line];
    const byNo = (ln) => st.lines.filter((x) => x.line === ln)[0];
    const okOf = (L) => st.probe[L.line] && st.probe[L.line].state === 'ok';
    const heightOf = (L) => Number((st.probe[L.line] || {}).height) || 0;
    if (want) { const w = byNo(want); if (w && has(w)) return w; }
    const cur = byNo(st.cur);
    const cands = st.lines.filter(has);
    const oks = cands.filter(okOf);
    if (oks.length) {
      let top = oks[0];
      oks.forEach((L) => { if (heightOf(L) > heightOf(top)) top = L; });
      if (cur && okOf(cur) && heightOf(cur) >= heightOf(top)) return cur;
      return top;
    }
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
    addEventListener() { },
    dispatchEvent() { },
  };
  ctx.window = ctx;
  let playerOpen = false;
  ctx.MHPLAYER = {
    ensure: () => { playerOpen = true; return Promise.resolve(); },
    clearFail() { }, setOnsrc() { }, kickTick() { }, watchFail() { }, say() { },
    isOpen: () => playerOpen, showErr() { }, setQueue() { }, setSrcPending() { },
  };
  ctx.manganest = { api: opts.bridge || { mh_player_warm() { hostWarm.push(1); return Promise.resolve({ ok: true }); } } };

  const lines = (opts.lines || [{ line: 1, eps: [{ no: 1 }, { no: 2 }] }]).map((L) => JSON.parse(JSON.stringify(L)));
  const OS = {
    api: (url) => url === '/api/anime/onsrc/sources'
      ? Promise.resolve({ sources: [
        { id: 'src1', label: '源一', order: 1 }, { id: 'src2', label: '源二', order: 2 },
        { id: 'src3', label: '源三', order: 3 }, { id: 'src4', label: '源四', order: 4 },
        { id: 'src5', label: '源五', order: 5 },
      ] })
      : Promise.resolve({ ok: true }),
    post, toast: (m) => toasts.push(m),
    onsrcPaintLines() { }, onsrcPickLine,
    onsrcAskSwitch: (o, st, ep, why) => asked.push(why),
    osProbeOf: () => ({}), osProbeDrop() { },
    osFacts: () => '', osEpN() { }, rebuildEps() { },
    PLAY_TIMING: Object.assign({
      probeSettleMs: 1500, probeTotalMs: 4500, probeClientMs: 7000,
      retryGapMs: 40, relayRounds: 6, relayBudgetMs: 40000, relayGapMs: 0,
    }, opts.playTiming || {}),
  };
  vm.createContext(ctx);
  vm.runInContext(read('anime-onsrc-switch.js'), ctx);
  vm.runInContext(read('onsrc/play.js'), ctx);
  const mod = ctx.MH_ONSRC_PLAY(OS);

  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      let pick = null, at = Infinity;
      for (const [id, t] of timers) if (t.at < at) { at = t.at; pick = id; }
      if (pick === null || at > target) break;
      now = at;
      const t = timers.get(pick);
      timers.delete(pick);
      t.fn();
      await flush(4);
    }
    now = target;
    await flush(6);
  }

  const st = {
    lines, cur: opts.cur || lines[0].line, ep: 1, probe: opts.probe || {}, picked: false,
    halted: false, eps: [{ no: 1 }, { no: 2 }], src: opts.src || 'src1', last: 0,
  };
  const o = { sid: opts.sid || 's1', title: '测试番', source: st.src, src: st.src, srcLabel: '源一', year: '2026', subject: 'sub', eps: [] };
  const ui = {
    msgEl: mkEl(), epEl: mkEl(), wrap: { isConnected: true, querySelector: () => null },
    factsEl: null, epN: null, descBox: null, descEl: null,
  };
  const btn = () => ({ classList: { contains: () => false, add() {}, remove() {} }, isConnected: true, querySelector: () => null });

  return {
    mod, ctx, st, o, ui, btn, calls, toasts, asked, warmPosts, hostWarm, timers, advance,
    playCalls: () => calls.filter((c) => c.url === '/api/anime/onsrc/play'),
    autoCalls: () => calls.filter((c) => c.url === '/api/anime/onsrc/auto'),
    openCalls: () => calls.filter((c) => c.url === '/api/anime/onsrc/open'),
  };
}

test('① 连点第1集(慢)再点第2集(快)：第1集晚到/过期后绝不 /open、不改 UI、不触发 autoSwitch', async () => {
  const d1 = deferred(), d2 = deferred();
  const h = harness({
    lines: [{ line: 1, eps: [{ no: 1 }, { no: 2 }] }],
    playPlan: (b) => {
      if (b.ep === 1) return d1.p;
      if (b.ep === 2) return d2.p;
      return Promise.resolve({ ok: false, error: 'unexpected' });
    },
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
  await flush(4);
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 2, h.btn());
  await flush(4);
  const p1 = h.playCalls().find((c) => c.body.ep === 1);
  const p2 = h.playCalls().find((c) => c.body.ep === 2);
  assert.ok(p1 && p1.body.gen > 0, '第1集请求带 gen');
  assert.ok(p2 && p2.body.gen > p1.body.gen, '第2集 gen 更大');
  d2.resolve({ ok: true, token: 'tk-ep2', ads: null });
  await flush(10);
  assert.equal(h.openCalls().length, 1, '第2集成功 /open 一次');
  assert.equal(h.openCalls()[0].body.token, 'tk-ep2');
  assert.equal(h.st.last, 2, 'UI/状态停在第2集');
  assert.equal(h.st.ep, 1);
  /* 第1集晚返回成功：必须被代际丢弃 */
  d1.resolve({ ok: true, token: 'tk-ep1', ads: null });
  await flush(10);
  assert.equal(h.openCalls().length, 1, '第1集晚返回后绝不调用 /open');
  assert.ok(!h.openCalls().some((c) => c.body.token === 'tk-ep1'), '旧 token 未交给播放器');
  assert.equal(h.st.last, 2, '状态仍是第2集');
  assert.equal(h.autoCalls().length, 0, '不因旧代际触发 autoSwitch');
  assert.match(h.ui.msgEl.textContent, /正在播/);
});

test('①b 旧代际收到后端 stale_gen：静默作废，不 /open、不 autoSwitch', async () => {
  const d1 = deferred(), d2 = deferred();
  const h = harness({
    lines: [{ line: 1, eps: [{ no: 1 }, { no: 2 }] }],
    playPlan: (b) => (b.ep === 1 ? d1.p : d2.p),
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
  await flush(4);
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 2, h.btn());
  await flush(4);
  d2.resolve({ ok: true, token: 'tk-ep2', ads: null });
  await flush(10);
  d1.resolve({ ok: false, error: 'stale_gen', stale: true });
  await flush(10);
  assert.equal(h.openCalls().length, 1);
  assert.equal(h.autoCalls().length, 0, 'stale_gen 不触发 autoSwitch');
  assert.equal(h.st.last, 2);
});

test('② 本源3条线全失败：startup 连续多轮 /auto（含 auto_blocked 不再静默吞）直到某源 ok 并成功 /open', async () => {
  const h = harness({
    lines: [
      { line: 1, eps: [{ no: 1 }] }, { line: 2, eps: [{ no: 1 }] }, { line: 3, eps: [{ no: 1 }] },
    ],
    playTiming: { probeTotalMs: 60, probeSettleMs: 20, probeClientMs: 100, retryGapMs: 5, relayGapMs: 0 },
    playPlan: (b) => {
      if (b.probeOnly && b.source === 'src1') return Promise.resolve({ ok: false, error: '404' });
      if (b.probeOnly && b.source === 'src3') return Promise.resolve({ ok: true, probe: true, height: 1080 });
      return Promise.resolve({ ok: true, token: 'tk-' + b.source + '-' + b.line, ads: null });
    },
    autoPlan: (b, n) => {
      if (n === 1) return Promise.resolve({ ok: false, error: '还没出画面，不自动换源', code: 'auto_blocked' });
      if (n === 2) return Promise.resolve({ ok: false, error: '所有源都没找到能播的线路', code: 'all_failed', tried: [{ source: 'src2' }, { source: 'src3' }] });
      return Promise.resolve({
        ok: true, source: 'src4', sid: 's4', gen: b.gen,
        lines: [
          { line: 41, eps: [{ no: 1 }] },
          { line: 42, eps: [{ no: 1 }] },
        ],
        cur: 41, pos: 0, token: 'tk-src4',
      });
    },
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
  await flush(6);
  /* 等并行 probe 窗口收尾 + 接力轮次 */
  await h.advance(80);
  await h.advance(10);
  await h.advance(10);
  await h.advance(10);
  await h.advance(20);

  const probesInit = h.playCalls().filter((c) => c.body.probeOnly === true && c.body.source === 'src1');
  assert.equal(probesInit.length, 3, '默认起播并行 probe 最多 3 条候选（本源）');
  const probesNew = h.playCalls().filter((c) => c.body.probeOnly === true && c.body.source === 'src4');
  assert.ok(probesNew.length >= 1, '换到新源后同样受控并行 probe 选线');
  const autos = h.autoCalls();
  assert.ok(autos.length >= 3, 'startup 阶段连续多轮 /auto，不再 1 次失败就静默（实际 ' + autos.length + ' 轮）');
  autos.forEach((c) => {
    assert.equal(c.body.startup, true, '/auto 带 startup:true');
    assert.ok(c.body.gen > 0, '/auto 带 gen');
  });
  assert.ok(autos[1].body.exclude.includes('src1'), '后续轮排除本源避免原地打转');
  assert.ok(autos[2].body.exclude.includes('src1') && autos[2].body.exclude.includes('src2'), '排除已试过的源');
  assert.ok(autos.length <= 6, '接力受轮次上限保护');
  const opens = h.openCalls();
  assert.ok(opens.some((c) => c.body.token === 'tk-src4'), '某源 ok 后成功 /open');
  assert.equal(h.st.src, 'src4', '已切到成功的新源');
  assert.match(h.ui.msgEl.textContent, /正在播/);
  assert.equal(h.asked.length, 0, '接力成功不弹“都不行”浮窗');
});

test('②b 全部源都失败：接力到轮次上限后走现有失败提示（不静默黑屏）', async () => {
  const h = harness({
    lines: [{ line: 1, eps: [{ no: 1 }] }],
    playTiming: { retryGapMs: 1, relayGapMs: 0, relayRounds: 3 },
    playPlan: (b) => (b.probeOnly
      ? Promise.resolve({ ok: true, probe: true, height: 720 })
      : Promise.resolve({ ok: false, error: '解析失败' })),
    autoPlan: () => Promise.resolve({ ok: false, error: '没有可用的源', code: 'all_failed' }),
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
  await flush(6);
  await h.advance(5);
  await h.advance(5);
  await h.advance(5);
  await h.advance(5);
  assert.equal(h.autoCalls().length, 3, '到轮次上限停止');
  assert.equal(h.ui.msgEl.hidden, false, '失败有可见反馈');
  assert.equal(h.ui.msgEl.className, 'osmsgtxt bad');
  assert.ok(h.asked.length >= 1, '走现有 onsrcAskSwitch 失败路径');
});

test('③a 手动指定 want 线路优先生效，不并行抢别的线', async () => {
  const h = harness({
    lines: [
      { line: 1, eps: [{ no: 1 }] }, { line: 2, eps: [{ no: 1 }] }, { line: 3, eps: [{ no: 1 }] },
    ],
    probe: { 2: { state: 'ok', height: 1080 }, 3: { state: 'ok', height: 1080 } },
    cur: 2,
    playPlan: (b) => Promise.resolve(b.probeOnly
      ? { ok: true, probe: true, height: 1080 }
      : { ok: true, token: 'tk-line-' + b.line, ads: null }),
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn(), 1);
  await flush(12);
  const plays = h.playCalls();
  assert.equal(plays.filter((c) => c.body.probeOnly === true).length, 0, 'want 指定时不发并行 probe');
  assert.equal(plays[0].body.line, 1, '先直接尊重 want 线路');
  assert.equal(h.openCalls().length, 1);
  assert.equal(h.openCalls()[0].body.token, 'tk-line-1');
  assert.equal(h.st.cur, 1);
});

test('③b 默认起播并行候选：选 height 更高且 ok 的项（未知 height 排后），并行预热触发', async () => {
  const dp = { 1: deferred(), 2: deferred(), 3: deferred() };
  const h = harness({
    lines: [
      { line: 1, eps: [{ no: 1 }] }, { line: 2, eps: [{ no: 1 }] }, { line: 3, eps: [{ no: 1 }] },
    ],
    playPlan: (b) => {
      if (b.probeOnly) return dp[b.line].p;
      return Promise.resolve({ ok: true, token: 'tk-formal-' + b.line, ads: null });
    },
  });
  h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
  await flush(6);
  const probes = h.playCalls().filter((c) => c.body.probeOnly === true);
  assert.equal(probes.length, 3, '3 条候选同时 probeOnly');
  assert.ok(h.warmPosts.length >= 1, '与 probe 同时发起 /warm 预热');
  assert.equal(h.hostWarm.length, 0, '起播不调用宿主 mh_player_warm');
  /* 第1条先返回（720p），触发 settle 窗口；窗口内第2条返回 1080p、第3条失败 */
  dp[1].resolve({ ok: true, probe: true, height: 720 });
  await flush(4);
  dp[3].resolve({ ok: false, error: '解析失败' });
  dp[2].resolve({ ok: true, probe: true, height: 1080 });
  await flush(4);
  assert.equal(h.playCalls().filter((c) => !c.body.probeOnly && c.body.line).length, 0, '收集窗口未结束前不急着定 winner');
  await h.advance(1500);
  await flush(10);
  const formal = h.playCalls().filter((c) => c.body.probeOnly === false);
  assert.equal(formal.length, 1, '窗口结束后只对 winner 发一次正式 /play');
  assert.equal(formal[0].body.line, 2, '选 height=1080 的第2条');
  assert.ok(formal[0].body.gen > 0, '正式 /play 带 gen');
  assert.equal(h.openCalls().length, 1);
  assert.equal(h.openCalls()[0].body.token, 'tk-formal-2');
  assert.equal(h.st.cur, 2, '当前线路切到 winner');
  assert.match(h.ui.msgEl.textContent, /正在播/);
});

test('④ autoSwitch 旧调用（无 opts）兼容：body 不带 gen/startup，失败错误仍按原语义抛出', async () => {
  const h = harness({
    autoPlan: () => Promise.resolve({ ok: false, error: '还没出画面，不自动换源', code: 'auto_blocked' }),
  });
  await assert.rejects(() => h.mod.SWITCH.autoSwitch(h.ui, h.o, 1, h.st, null), (e) => e.code === 'auto_blocked');
  const auto = h.autoCalls()[0];
  assert.ok(auto, '旧调用仍走 /api/anime/onsrc/auto');
  assert.equal('gen' in auto.body, false, '旧调用不带 gen');
  assert.equal('startup' in auto.body, false, '旧调用不带 startup');
  assert.equal(auto.body.title, '测试番');
  assert.equal(auto.body.ep, 1);
  assert.equal(auto.body.source, 'src1');
});

test('⑤ 起播不调用宿主 mh_player_warm：桥虽会抛错/拒绝也不被触碰，起播正常完成 /open', async () => {
  let warmCalls = 0;
  const bridges = [
    { mh_player_warm() { warmCalls++; throw new Error('boom'); } },
    { mh_player_warm() { warmCalls++; return Promise.reject(new Error('warm failed')); } },
    { mh_player_warm() { warmCalls++; return Promise.resolve({ ok: true }); } },
    undefined,
  ];
  for (const bridge of bridges) {
    warmCalls = 0;
    const h = harness({ bridge });
    h.mod.onsrcPlayEp(h.ui, h.o, h.st, 1, h.btn());
    await flush(10);
    assert.equal(warmCalls, 0, '起播不调用宿主 mh_player_warm');
    assert.equal(h.hostWarm.length, 0, '宿主 warm 标记数组为空');
    assert.equal(h.openCalls().length, 1, '起播正常完成 /open');
    assert.match(h.ui.msgEl.textContent, /正在播/);
  }
});

test('⑥ 跨刷新 gen 单调：新页面实例（时钟前进）的首个 gen 大于旧实例最后 gen（15s 内不触发 stale_gen）', async () => {
  const h1 = harness();
  h1.mod.onsrcPlayEp(h1.ui, h1.o, h1.st, 1, h1.btn());
  await flush(6);
  h1.mod.onsrcPlayEp(h1.ui, h1.o, h1.st, 2, h1.btn());
  await flush(6);
  const gens1 = h1.playCalls().map((c) => c.body.gen).filter((g) => g > 0);
  assert.ok(gens1.length >= 1 && gens1[0] >= 1001 && gens1[0] < 2000000000, 'gen 为时间大数起点（测试时钟 now=1000）');
  const last1 = Math.max(...gens1);
  /* 模拟刷新后 2 秒（15s 空闲窗口内）重进页面：模块重新求值 */
  const h2 = harness({ now: 3000 });
  h2.mod.onsrcPlayEp(h2.ui, h2.o, h2.st, 1, h2.btn());
  await flush(6);
  const g2 = h2.playCalls().find((c) => c.body.gen > 0).body.gen;
  assert.ok(g2 > last1, '新实例 gen(' + g2 + ') > 旧实例末 gen(' + last1 + ')');
});

test('⑦ autoSwitch: tried 对象数组/字符串混合只提取源 key；gen 为数字字符串或 0 时不误判 stale_gen', async () => {
  const h = harness({
    autoPlan: () => Promise.resolve({
      ok: false, error: '所有源都没找到能播的线路', code: 'all_failed',
      tried: [{ source: 'age' }, 'girigiri', { id: '  akianime ' }, { why: 'no source' }, null],
    }),
  });
  await assert.rejects(
    () => h.mod.SWITCH.autoSwitch(h.ui, h.o, 1, h.st, null, { startup: true, gen: 1234567890 }),
    (e) => e.code === 'all_failed' && Array.isArray(e.exclude) && e.exclude.join(',') === 'age,girigiri,akianime'
  );
  var h2gen = 1234567890;
  const h2 = harness({
    autoPlan: () => Promise.resolve({
      ok: true, source: 'src2', sid: 's2', gen: String(h2gen), lines: [{ line: 1, eps: [{ no: 1 }] }], cur: 1, pos: 0, token: 'tk',
    }),
  });
  const r = await h2.mod.SWITCH.autoSwitch(h2.ui, h2.o, 1, h2.st, null, { startup: true, gen: 1234567890 });
  assert.equal(r.ok, true, '字符串数字 gen 相等不误判 stale_gen');
  assert.equal(h2.autoCalls()[0].body.gen, 1234567890);
  /* 失败响应缺 gen（null，如 auto_blocked）不因 Number(null)!==gen 误判 stale_gen */
  const h3 = harness({
    autoPlan: () => Promise.resolve({ ok: false, error: '所有源都没找到能播的线路', code: 'all_failed', gen: null }),
  });
  await assert.rejects(
    () => h3.mod.SWITCH.autoSwitch(h3.ui, h3.o, 1, h3.st, null, { startup: true, gen: 1234567890 }),
    (e) => e.code === 'all_failed' && e.code !== 'stale_gen'
  );
  /* 后端明确 stale:true 仍判 stale_gen（即便响应 gen 为 0） */
  const h4 = harness({
    autoPlan: () => Promise.resolve({ ok: false, error: 'stale_gen', stale: true, gen: 0 }),
  });
  await assert.rejects(
    () => h4.mod.SWITCH.autoSwitch(h4.ui, h4.o, 1, h4.st, null, { startup: true, gen: 1234567890 }),
    (e) => e.code === 'stale_gen'
  );
});

test('⑧ 旧式 autoSwitch（不传 opts.gen）回显 gen:0 正常成功；显式 gen 与回显不一致才判 stale 丢弃', async () => {
  /* 旧式调用（armFail 等不传 opts）后端默认 gen=0 并回显：必须正常 resolve + applySwitch + /open */
  const okPlan = () => Promise.resolve({
    ok: true, source: 'src2', sid: 's2', gen: 0,
    lines: [{ line: 1, eps: [{ no: 1 }] }], cur: 1, pos: 0, token: 'tk-old',
  });
  const h = harness({ autoPlan: okPlan });
  const r = await h.mod.SWITCH.autoSwitch(h.ui, h.o, 1, h.st, null);
  assert.equal(r.ok, true, '旧调用 gen:0 不判 stale_gen');
  assert.equal(h.autoCalls()[0].body.gen === undefined, true, '旧调用 body 不带 gen');
  assert.equal(h.openCalls().length, 1, '旧调用成功走 /open');
  assert.equal(h.st.src, 'src2', '旧调用成功提交新源');
  assert.match(h.ui.msgEl.textContent, /正在播/);
  /* opts 存在但 gen 为空/0 同样按旧式兼容处理 */
  const h0 = harness({ autoPlan: okPlan });
  const r0 = await h0.mod.SWITCH.autoSwitch(h0.ui, h0.o, 1, h0.st, null, { gen: 0 });
  assert.equal(r0.ok, true, 'gen:0 按旧式兼容');
  assert.equal(h0.autoCalls()[0].body.gen === undefined, true, 'gen:0 不发 gen');
  assert.equal(h0.openCalls().length, 1);
  /* 旧式调用若后端明确 stale:true 仍判 stale_gen */
  const hs = harness({ autoPlan: () => Promise.resolve({ ok: false, error: 'stale_gen', stale: true, gen: 0 }) });
  await assert.rejects(
    () => hs.mod.SWITCH.autoSwitch(hs.ui, hs.o, 1, hs.st, null),
    (e) => e.code === 'stale_gen' && e.stale === true
  );
  /* 显式 gen=123 后端回 gen:0 或 gen:122 → stale_gen 丢弃，不 /open、不改源 */
  for (const back of [0, 122]) {
    const hg = harness({
      autoPlan: () => Promise.resolve({
        ok: true, source: 'src2', sid: 's2', gen: back,
        lines: [{ line: 1, eps: [{ no: 1 }] }], cur: 1, pos: 0, token: 'tk-x',
      }),
    });
    await assert.rejects(
      () => hg.mod.SWITCH.autoSwitch(hg.ui, hg.o, 1, hg.st, null, { startup: true, gen: 123 }),
      (e) => e.code === 'stale_gen' && e.stale === true,
      '请求 gen=123 回显 gen=' + back + ' 判 stale'
    );
    assert.equal(hg.autoCalls()[0].body.gen, 123);
    assert.equal(hg.openCalls().length, 0, 'stale 丢弃不 /open');
    assert.equal(hg.st.src, 'src1', 'stale 丢弃不改当前源');
  }
});

/* 锁死 freevar 修复：生产装配 anime-onsrc.js 的 OS 上下文必须显式声明 PLAY_TIMING 键，
   否则 play.js 里的 OS.PLAY_TIMING 会被 freevar（方向二：C.xxx 但 C 上没这个键）判违规。
   play.js 读取 OS.PLAY_TIMING 的行为已由上面的 harness（始终注入 PLAY_TIMING）覆盖。 */
test('⑨ 生产装配 anime-onsrc.js：OS 上下文显式声明 PLAY_TIMING 键（freevar 方向二不再把 OS.PLAY_TIMING 判为未声明键）', () => {
  const src = read('anime-onsrc.js');
  assert.match(src, /PLAY_TIMING\s*:\s*ctx\.PLAY_TIMING/, 'anime-onsrc.js 的 OS 上下文需声明 PLAY_TIMING（从 ctx 透传，缺省走默认值）供 play.js 读取');
});
