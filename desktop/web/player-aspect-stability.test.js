'use strict';
/* 非 16:9 视频画面比例稳定性：轮询偶发缺 videoAspect 时保留最近已知比例，
   不退回 16/9 造成矩形反复跳变；换集/未知时才回落。全部走真实 stage.js 函数。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const WEB = __dirname;
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function makeStageHarness() {
  const hostCalls = [];
  const stageEl = {
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 800 }; },
  };
  const sandbox = {
    console, Object, Array, String, Number, Math, Date, JSON, isFinite, parseFloat,
    document: {
      body: { classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } } },
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      getElementById(id) { return id === 'pdStage' ? stageEl : null; },
    },
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
    getComputedStyle() { return { getPropertyValue() { return '14'; } }; },
    requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    setTimeout() { return 0; }, clearTimeout() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('player/stage.js'), sandbox);
  const factory = sandbox.window.MHPD_STAGE;
  assert.equal(typeof factory, 'function', 'player/stage.js 必须导出 window.MHPD_STAGE');

  const S = {
    open: true, mini: false, full: false, vidShown: true,
    root: null, wrap: null, st: { aspect: 'no', videoAspect: 4 / 3 },
    holeKey: '', sentVid: null, mediaGen: 1,
  };
  const C = {
    S, ICON: {}, $: (id) => (id === 'pdStage' ? stageEl : null),
    BARS_MS: 1700, EDGE_TOP: 38, EDGE_BOT: 56, EDGE_DWELL: 120,
    host(name, arg) { hostCalls.push([name, arg]); return Promise.resolve({ ok: true }); },
  };
  const stage = factory(C);
  return { stage, S, hostCalls };
}

test('videoAspect 缺一轮仍保持 4:3，不退回 16:9', () => {
  const { stage, S } = makeStageHarness();
  const r43 = stage.videoRect({ x: 0, y: 0, w: 1000, h: 800, dpr: 1, vw: 1280, vh: 720, r: 0 });
  assert.ok(Math.abs(r43.w / r43.h - 4 / 3) < 0.002, '首轮应得到 4:3 矩形');

  S.st = { aspect: 'no' }; // 这一轮 videoAspect 短暂缺失
  const again = stage.videoRect({ x: 0, y: 0, w: 1000, h: 800, dpr: 1, vw: 1280, vh: 720, r: 0 });
  assert.ok(Math.abs(again.w / again.h - 4 / 3) < 0.002, '缺值轮仍保持 4:3');
  assert.deepEqual(again, r43, '矩形与上一轮一致，不退回 16:9');
});

test('连续轮询缺失/恢复交替不抖动，layout 只发一次', () => {
  const { stage, S, hostCalls } = makeStageHarness();
  const base = { x: 0, y: 0, w: 1000, h: 800, dpr: 1, vw: 1280, vh: 720, r: 0 };
  assert.equal(stage.layoutOnce(), true, '首拍发出 4:3 矩形');
  const first = hostCalls.filter((c) => c[0] === 'mh_player_layout');
  assert.equal(first.length, 1);
  const w0 = first[0][1].w, h0 = first[0][1].h;

  for (let i = 0; i < 8; i++) {
    S.st = i % 2 === 0 ? { aspect: 'no' } : { aspect: 'no', videoAspect: 4 / 3 };
    assert.equal(stage.layoutOnce(), false, '第 ' + i + ' 轮比例未变，不重复发 layout');
    const r = stage.videoRect(base);
    assert.ok(Math.abs(r.w / r.h - 4 / 3) < 0.002, '第 ' + i + ' 轮保持 4:3');
  }
  const all = hostCalls.filter((c) => c[0] === 'mh_player_layout');
  assert.equal(all.length, 1, '持续轮询只发一次 layout');
  assert.equal(all[0][1].w, w0);
  assert.equal(all[0][1].h, h0);
});

test('真正未知才回落 16:9；换集清掉旧比例缓存', () => {
  const { stage, S } = makeStageHarness();
  const base = { x: 0, y: 0, w: 1000, h: 800, dpr: 1, vw: 1280, vh: 720, r: 0 };
  stage.videoRect(base); // 先记住 4:3
  S.mediaGen = 2;        // 换集
  S.st = { aspect: 'no' };
  const fresh = stage.videoRect(base);
  assert.ok(Math.abs(fresh.w / fresh.h - 16 / 9) < 0.002, '新片比例未知时回落 16:9');
  S.st = { aspect: 'no', videoAspect: 16 / 9 };
  const r169 = stage.videoRect(base);
  assert.ok(Math.abs(r169.w / r169.h - 16 / 9) < 0.002, '新片 16:9 正常');
});
