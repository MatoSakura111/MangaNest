/* 播放器自动跳过片头/片尾（按番记忆）纯逻辑单测
   跑法：node --test desktop/web/player/autoskip.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EX = require('./extras.js');

const CHAPTERS = [
  { index: 0, title: 'Avant', time: 0 },
  { index: 1, title: 'OP', time: 72 },
  { index: 2, title: 'Part A', time: 162 },
  { index: 3, title: 'Part B', time: 720 },
  { index: 4, title: 'Ending', time: 1320 },
  { index: 5, title: 'Next Episode Preview', time: 1410 }
];

function withLocalStorage(fn) {
  const bag = {};
  global.localStorage = {
    getItem: (k) => (k in bag ? bag[k] : null),
    setItem: (k, v) => { bag[k] = String(v); },
  };
  try { return fn(bag); } finally { delete global.localStorage; }
}

test('自动跳过开关默认关闭，按番记忆读写互不影响', () => {
  withLocalStorage(() => {
    const keyA = EX.seriesKeyOf({ title: '番A · 第 1 话', kind: 'url' }, { title: '番A' });
    const keyB = EX.seriesKeyOf({ title: '番B · 第 1 话', kind: 'url' }, { title: '番B' });
    assert.strictEqual(EX.autoSkipEnabled({}), false);
    assert.strictEqual(EX.autoSkipEnabled(EX.getSeriesPref(keyA)), false);

    assert.strictEqual(EX.setAutoSkipPref(keyA, true), true);
    assert.strictEqual(EX.autoSkipEnabled(EX.getSeriesPref(keyA)), true);
    assert.strictEqual(EX.autoSkipEnabled(EX.getSeriesPref(keyB)), false);

    EX.patchSeriesPref(keyA, { subDelay: 0.2 });
    assert.strictEqual(EX.getSeriesPref(keyA).autoSkip, true, '其它按番偏好写入不丢 autoSkip');

    EX.setAutoSkipPref(keyA, false);
    assert.strictEqual(EX.autoSkipEnabled(EX.getSeriesPref(keyA)), false);
  });
});

test('autoSkipIntervals 只认明确 OP/ED 区间：章节边界、记忆片头、顶到片尾的 ED 不参与', () => {
  const list = EX.autoSkipIntervals(1440, CHAPTERS, {});
  const op = list.find((x) => x.kind === 'op');
  const ed = list.find((x) => x.kind === 'ed');
  assert.ok(op && op.start === 72 && op.end === 162 && op.target === 162 && op.source === 'chapter');
  assert.ok(ed && ed.start === 1320 && ed.end === 1410 && ed.target === 1410);

  // 无后续章节的 Ending 直接顶到片尾：不自动跳过，避免抢片尾连播卡/自动下一集
  const noPost = EX.autoSkipIntervals(1440, [
    { title: 'OP', time: 60 },
    { title: 'Part A', time: 150 },
    { title: 'Ending', time: 1320 }
  ], {});
  assert.strictEqual(noPost.some((x) => x.kind === 'ed'), false);

  // 无章节时按番记忆 opStart/opDur 给出记忆区间
  const mem = EX.autoSkipIntervals(1440, [], { opStart: 60, opDur: 90 });
  assert.strictEqual(mem.length, 1);
  assert.strictEqual(mem[0].kind, 'op');
  assert.strictEqual(mem[0].start, 60);
  assert.strictEqual(mem[0].end, 150);
  assert.strictEqual(mem[0].source, 'memory');

  // 太短的视频/区间不生成
  assert.strictEqual(EX.autoSkipIntervals(40, CHAPTERS, {}).length, 0);
});

test('关闭时不触发；开启后进入起点附近只触发一次', () => {
  const st = EX.createAutoSkipState();
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: CHAPTERS, playing: true, now: 1000 };
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 72, pref: {} })), null, '默认关闭不触发');

  const on = { autoSkip: true };
  const act = EX.autoSkipStep(st, Object.assign({}, base, { pos: 71.8, pref: on }));
  assert.ok(act && act.kind === 'op' && act.target === 162 && act.from === 71.8);

  // 同一集同一区间即使仍在窗口内也不再触发
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 73, pref: on, now: 1300 })), null);

  // 自己跳到目标后落位，也不得再次触发
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 162, pref: on, now: 1600 })), null);
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 162.3, pref: on, now: 1900 })), null);

  // 进入片尾区间：独立区间可触发一次
  const ed = EX.autoSkipStep(st, Object.assign({}, base, { pos: 1321, pref: on, now: 5000 }));
  assert.ok(ed && ed.kind === 'ed' && ed.target === 1410);
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 1322, pref: on, now: 5300 })), null);

  // 区间外不触发
  const st2 = EX.createAutoSkipState();
  assert.strictEqual(EX.autoSkipStep(st2, Object.assign({}, base, { pos: 400, pref: on })), null);
});

test('暂停、hidden、拖动/菜单等非播放态不触发', () => {
  const on = { autoSkip: true };
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: CHAPTERS, pref: on, now: 1000 };
  assert.strictEqual(EX.autoSkipStep(EX.createAutoSkipState(), Object.assign({}, base, { pos: 72, playing: false })), null);
  assert.strictEqual(EX.autoSkipStep(EX.createAutoSkipState(), Object.assign({}, base, { pos: 72, playing: true, hidden: true })), null);
});

test('切集/换源（mediaGen 或 epKey 变化）重置状态，新一集可再次触发', () => {
  const on = { autoSkip: true };
  const st = EX.createAutoSkipState();
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: CHAPTERS, pref: on, playing: true, now: 1000 };
  assert.ok(EX.autoSkipStep(st, Object.assign({}, base, { pos: 72 })));
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 73, now: 1300 })), null);

  // 切集：mediaGen 递增
  const ep2 = EX.autoSkipStep(st, Object.assign({}, base, { gen: 2, epKey: 'ep2', pos: 72, now: 2000 }));
  assert.ok(ep2 && ep2.kind === 'op', '新一集自动跳过重新生效');

  // 换源：即使 mediaGen 未变，媒体键变化也重置
  const src2 = EX.autoSkipStep(st, Object.assign({}, base, { gen: 2, epKey: 'ep2-src2', pos: 72, now: 3000 }));
  assert.ok(src2 && src2.kind === 'op');
});

test('外部 seek / 手动 S 跳过：清掉旧撤销并重置已触发状态', () => {
  const on = { autoSkip: true };
  const st = EX.createAutoSkipState();
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: CHAPTERS, pref: on, playing: true, now: 1000 };
  assert.ok(EX.autoSkipStep(st, Object.assign({}, base, { pos: 72 })));
  assert.ok(st.undo);
  // 落到自动跳转目标
  EX.autoSkipStep(st, Object.assign({}, base, { pos: 162, now: 1300 }));

  // 手动 S 跳到别处（外部位置跳变）
  EX.autoSkipStep(st, Object.assign({}, base, { pos: 300, now: 2000 }));
  assert.strictEqual(st.undo, null, '外部 seek 清掉旧撤销');
  assert.strictEqual(EX.takeAutoSkipUndo(st, 1, 2000), null);

  // 再次 seek 回片头起点附近：状态已重置，可重新触发一次
  const again = EX.autoSkipStep(st, Object.assign({}, base, { pos: 72, now: 3000 }));
  assert.ok(again && again.kind === 'op');
});

test('撤销一次性回到跳转前位置，撤销落位后不会再次自动跳过', () => {
  const on = { autoSkip: true };
  const st = EX.createAutoSkipState();
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: CHAPTERS, pref: on, playing: true, now: 1000 };
  const act = EX.autoSkipStep(st, Object.assign({}, base, { pos: 72 }));
  assert.ok(act);
  assert.strictEqual(act.from, 72);
  assert.strictEqual(act.target, 162);

  const u = EX.takeAutoSkipUndo(st, 1, 1500);
  assert.ok(u && u.from === 72 && u.to === 162 && u.kind === 'op');
  assert.strictEqual(EX.takeAutoSkipUndo(st, 1, 1500), null, '撤销只能取一次');

  // 撤销 seek 回到 72：属于自己发起的落位，保留 fired，不得立刻再跳
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 72, now: 1800 })), null);
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 72.3, now: 2100 })), null);

  // 旧代次的撤销不可用
  const st2 = EX.createAutoSkipState();
  assert.ok(EX.autoSkipStep(st2, Object.assign({}, base, { pos: 72 })));
  assert.strictEqual(EX.takeAutoSkipUndo(st2, 99, 1500), null);
});

test('记忆片头区间（无章节）也能自动跳过', () => {
  const on = { autoSkip: true, opStart: 60, opDur: 90 };
  const st = EX.createAutoSkipState();
  const base = { gen: 1, epKey: 'ep1', dur: 1440, chapters: [], pref: on, playing: true, now: 1000 };
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 30 })), null);
  const act = EX.autoSkipStep(st, Object.assign({}, base, { pos: 61 }));
  assert.ok(act && act.kind === 'op' && act.target === 150 && act.source === 'memory');
  assert.strictEqual(EX.autoSkipStep(st, Object.assign({}, base, { pos: 62, now: 1300 })), null);
});
