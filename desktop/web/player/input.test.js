/* 键盘状态机单测
   跑法：node --test desktop/web/player/input.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const MHInput = require('./input.js');

function mk(duration) {
  const m = MHInput.create();
  if (duration) m.setDuration(duration);
  return m;
}

test('单击 → 3s 起步', () => {
  const m = mk(1440);
  assert.deepStrictEqual(m.keydown('ArrowRight', 0), []);
  const out = m.keyup('ArrowRight', 120);
  assert.deepStrictEqual(out, [{ type: 'seek', dir: 1, delta: 3, total: 3, count: 1 }]);
});

test('700ms 内连按沿平滑曲线递增，且累计 total 为各步之和', () => {
  const m = mk(1440);
  const got = [];
  let t = 0;
  for (let i = 0; i < 6; i++) {
    m.keydown('ArrowRight', t);
    got.push(...m.keyup('ArrowRight', t + 80));
    t += 260;
  }
  const deltas = got.map((x) => x.delta);
  assert.strictEqual(deltas[0], 3);
  for (let i = 1; i < deltas.length; i++) {
    assert.ok(deltas[i] >= deltas[i - 1], `步长应单调非降: ${deltas}`);
  }
  assert.ok(deltas[5] > deltas[0], `连按步长应明显抬升: ${deltas}`);
  let sum = 0;
  for (const x of got) {
    sum += x.delta;
    assert.strictEqual(x.total, sum);
  }
});

test('曲线在视频总时长 1.6% 封顶且此后斜率为 0，不同总时长自适应缩放', () => {
  const cap24m = Math.round(MHInput.capFor(1440));
  const cap90m = Math.round(MHInput.capFor(5400));
  const cap3m = Math.round(MHInput.capFor(180));
  assert.strictEqual(cap24m, 23);
  assert.strictEqual(cap90m, 86);
  assert.strictEqual(cap3m, 3);
  const plateauAt = 1 + MHInput.RAMP_STEPS;
  assert.strictEqual(MHInput.stepFor(plateauAt, 1440), cap24m);
  assert.strictEqual(MHInput.stepFor(plateauAt + 1, 1440), cap24m);
  assert.strictEqual(MHInput.stepFor(plateauAt + 10, 1440), cap24m);
  // 逼近封顶时最后一段增量应小于中段加速增量（斜率平滑趋近 0）
  const midSlope = MHInput.stepFor(7, 1440) - MHInput.stepFor(6, 1440);
  const endSlope = MHInput.stepFor(plateauAt, 1440) - MHInput.stepFor(plateauAt - 1, 1440);
  assert.ok(endSlope < midSlope, `终点斜率(${endSlope})应小于中段(${midSlope})`);
});

test('超过 700ms 再按 → 回到 3s 起步', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  assert.strictEqual(m.keyup('ArrowRight', 50)[0].delta, 3);
  m.keydown('ArrowRight', 200);
  assert.ok(m.keyup('ArrowRight', 250)[0].delta >= 4);
  m.keydown('ArrowRight', 1100);
  const out = m.keyup('ArrowRight', 1150)[0];
  assert.strictEqual(out.delta, 3);
  assert.strictEqual(out.total, 3);
  assert.strictEqual(out.count, 1);
});

test('未达连按阈值直接按住 350ms → 进倍速 hold，349ms 不进', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  assert.deepStrictEqual(m.tick(349), []);
  assert.deepStrictEqual(m.tick(350), [{ type: 'hold', dir: 1 }]);
  assert.strictEqual(m.snapshot().state, 'hold');
});

test('连按达阈值后再按住 → 不触发倍速 hold，转入持续加速 fast_seek 并封顶零斜率', () => {
  const m = mk(1440);
  // 先连按 2 次（count = 1, 2）
  m.keydown('ArrowRight', 0);
  const s1 = m.keyup('ArrowRight', 60)[0];
  m.keydown('ArrowRight', 180);
  const s2 = m.keyup('ArrowRight', 240)[0];
  assert.strictEqual(s1.count, 1);
  assert.strictEqual(s2.count, 2);
  // 第 3 次按下并保持超过 350ms：触发 fast_seek 而非 hold
  m.keydown('ArrowRight', 360);
  assert.deepStrictEqual(m.tick(709), []);
  const firstFast = m.tick(710);
  assert.strictEqual(firstFast.length, 1);
  assert.strictEqual(firstFast[0].type, 'seek');
  assert.strictEqual(firstFast[0].fast, true);
  assert.strictEqual(m.snapshot().state, 'fast_seek');
  // 继续按住：按 FAST_TICK_MS 持续递增直到封顶并保持斜率为 0
  const steps = [firstFast[0].delta];
  let t = 710;
  for (let i = 0; i < 10; i++) {
    t += MHInput.FAST_TICK_MS;
    const out = m.tick(t);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].type, 'seek');
    assert.strictEqual(out[0].fast, true);
    steps.push(out[0].delta);
  }
  const cap = Math.round(MHInput.capFor(1440));
  assert.strictEqual(steps[steps.length - 1], cap);
  assert.strictEqual(steps[steps.length - 2], cap);
  // 松手结束 fast_seek（发 fast_seek_end 恢复插帧，不发 hold_end），下次单击立即回 3s 方便精调
  assert.deepStrictEqual(m.keyup('ArrowRight', t + 50), [{ type: 'fast_seek_end', dir: 1 }]);
  assert.strictEqual(m.snapshot().state, 'idle');
  m.keydown('ArrowRight', t + 120);
  assert.strictEqual(m.keyup('ArrowRight', t + 180)[0].delta, 3);
});

test('长按松手 → hold_end，不补 seek', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  m.tick(400);
  const out = m.keyup('ArrowRight', 1200);
  assert.deepStrictEqual(out, [{ type: 'hold_end', dir: 1 }]);
});

test('长按后立刻再单击 → 从 3s 重新算', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  m.tick(400);
  m.keyup('ArrowRight', 800);
  m.keydown('ArrowRight', 900);
  assert.strictEqual(m.keyup('ArrowRight', 950)[0].delta, 3);
});

test('系统 repeat 不叠加', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  assert.deepStrictEqual(m.keydown('ArrowRight', 30), []);
  assert.deepStrictEqual(m.keydown('ArrowRight', 60), []);
  assert.strictEqual(m.keyup('ArrowRight', 90)[0].count, 1);
});

test('左右混按：上一拍先结算，新方向从 3s 开始', () => {
  const m = mk(1440);
  m.keydown('ArrowRight', 0);
  const out = m.keydown('ArrowLeft', 100);
  assert.deepStrictEqual(out, [{ type: 'seek', dir: 1, delta: 3, total: 3, count: 1 }]);
  assert.strictEqual(m.snapshot().dir, -1);
  assert.strictEqual(m.keyup('ArrowLeft', 150)[0].delta, -3);
});

test('失焦：按住中的 hold 必须收掉，fast_seek 也归位且不误发 hold_end', () => {
  const m = mk(1440);
  m.keydown('ArrowLeft', 0);
  m.tick(400);
  assert.deepStrictEqual(m.reset(), [{ type: 'hold_end', dir: -1 }]);
  assert.strictEqual(m.snapshot().state, 'idle');

  m.keydown('ArrowRight', 1000); m.keyup('ArrowRight', 1050);
  m.keydown('ArrowRight', 1150); m.keyup('ArrowRight', 1200);
  m.keydown('ArrowRight', 1300);
  m.tick(1700);
  assert.strictEqual(m.snapshot().state, 'fast_seek');
  assert.deepStrictEqual(m.reset(), [{ type: 'fast_seek_end', dir: 1 }]);
  assert.strictEqual(m.snapshot().state, 'idle');
});

test('暂停时低连按按住 = 步进，不进倍速 hold', () => {
  const m = mk(1440);
  m.setPaused(true);
  m.keydown('ArrowRight', 0);
  assert.deepStrictEqual(m.tick(1000), []);
  assert.deepStrictEqual(m.keyup('ArrowRight', 1200), [
    { type: 'seek', dir: 1, delta: 3, total: 3, count: 1 }
  ]);
});

test('拖动进度条时屏蔽按键', () => {
  const m = mk(1440);
  m.setBlocked(true);
  assert.deepStrictEqual(m.keydown('ArrowRight', 0), []);
  m.setBlocked(false);
  m.keydown('ArrowRight', 10);
  assert.strictEqual(m.keyup('ArrowRight', 60)[0].delta, 3);
});
