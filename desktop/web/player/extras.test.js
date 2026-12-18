/* 播放器扩展逻辑单测（章节识别、OP/ED 跳过、音字幕轨匹配、预览量化）
   跑法：node --test desktop/web/player/extras.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EX = require('./extras.js');

test('seriesKeyOf 稳定归一化在线番与本地剧集目录名', () => {
  assert.strictEqual(
    EX.seriesKeyOf({ title: '水星领航员 · 第 5 话', media: 'D:\\Anime\\水星领航员 [bgm-531]\\ep05.mkv', kind: 'file' }, null),
    '水星领航员'
  );
  assert.strictEqual(
    EX.seriesKeyOf({ title: '无职转生 · S02E03', media: 'D:\\Anime\\无职转生\\Season 02\\03.mkv', kind: 'file' }, null),
    '无职转生/season 02'
  );
  assert.strictEqual(
    EX.seriesKeyOf({ title: '葬送的芙莉莲 · 第 1 集', kind: 'url' }, { title: '葬送的芙莉莲' }),
    '葬送的芙莉莲'
  );
});

test('classifyChapter 与 findSkipAction 精准识别 MKV OP/ED 章节边界', () => {
  const chapters = [
    { index: 0, title: 'Avant', time: 0 },
    { index: 1, title: 'OP', time: 72 },
    { index: 2, title: 'Part A', time: 162 },
    { index: 3, title: 'Part B', time: 720 },
    { index: 4, title: 'Ending', time: 1320 },
    { index: 5, title: 'Next Episode Preview', time: 1410 }
  ];
  assert.strictEqual(EX.classifyChapter('OP'), 'op');
  assert.strictEqual(EX.classifyChapter('片头曲'), 'op');
  assert.strictEqual(EX.classifyChapter('Ending'), 'ed');
  assert.strictEqual(EX.classifyChapter('Part A'), '');

  const opAct = EX.findSkipAction(80, 1440, chapters, null, true);
  assert.ok(opAct && opAct.kind === 'op' && opAct.target === 162);

  assert.strictEqual(EX.findSkipAction(300, 1440, chapters, null, true), null);

  const edAct = EX.findSkipAction(1330, 1440, chapters, null, true);
  assert.ok(edAct && edAct.kind === 'ed' && edAct.target === 1410 && !edAct.nextEp);

  // 无下集预告章节时，ED 直接提供下一集动作
  const edNext = EX.findSkipAction(1330, 1440, chapters.slice(0, 5), null, true);
  assert.ok(edNext && edNext.kind === 'ed' && edNext.nextEp === true);
});

test('无章节时按番记忆 opStart / opDur 触发跳过，S 键默认 +85s', () => {
  const m = EX.manualSkipAction(60, 1440, [], {}, true);
  assert.strictEqual(m.target, 145);
  assert.strictEqual(m.rememberStart, 60);

  const auto = EX.findSkipAction(62, 1440, [], { opStart: 60, opDur: 90 }, true);
  assert.ok(auto && auto.kind === 'op' && auto.target === 152);
});

test('matchTrack 按标题与语言稳定匹配跨集音轨/字幕轨', () => {
  const subs = [
    { id: 1, title: '繁日双语', lang: 'chi' },
    { id: 2, title: '简日双语 ASS', lang: 'chi' },
    { id: 3, title: 'English', lang: 'eng' }
  ];
  assert.strictEqual(EX.matchTrack(subs, { title: '简日双语 ASS', lang: 'chi' }).id, 2);
  assert.strictEqual(EX.matchTrack(subs, { title: '简日双语', lang: 'chi' }).id, 2);
  assert.strictEqual(EX.matchTrack(subs, { off: true }).id, 'no');
  assert.strictEqual(EX.matchTrack(subs, { title: 'Deutsch', lang: 'ger' }), null);
});

test('quantizePreviewSec 合理量化时间点', () => {
  assert.strictEqual(EX.quantizePreviewSec(121.3, 1440), 122);
  assert.strictEqual(EX.quantizePreviewSec(5000, 5400), 5000);
});

test('按番记住的弹幕匹配（pref.dm）可写、可改 sid、可清除', () => {
  const bag = {};
  global.localStorage = {
    getItem: (k) => (k in bag ? bag[k] : null),
    setItem: (k, v) => { bag[k] = String(v); },
  };
  try {
    const key = EX.seriesKeyOf({ title: '进击的巨人 · 第 2 话', media: 'D:\\Anime\\进击的巨人\\ep02.mkv', kind: 'file' }, null);
    assert.strictEqual(key, '进击的巨人');

    EX.patchSeriesPref(key, { dm: { query: '进击的巨人 最终季', sid: 400602, source: 'bili', at: 1 } });
    let dm = EX.getSeriesPref(key).dm;
    assert.strictEqual(dm.query, '进击的巨人 最终季');
    assert.strictEqual(dm.sid, 400602);
    assert.strictEqual(dm.source, 'bili');

    // sid 失效只清 sid，保留 query：下次自动重搜
    EX.patchSeriesPref(key, { dm: { query: dm.query, sid: 0, source: '', at: 2 } });
    dm = EX.getSeriesPref(key).dm;
    assert.strictEqual(dm.query, '进击的巨人 最终季');
    assert.strictEqual(dm.sid, 0);

    // 清除后整条 dm 变 null，且不影响同一番的其它偏好
    EX.patchSeriesPref(key, { sub: { id: 2 } });
    EX.patchSeriesPref(key, { dm: null });
    const cleared = EX.getSeriesPref(key);
    assert.strictEqual(cleared.dm, null);
    assert.strictEqual(cleared.sub.id, 2);
  } finally {
    delete global.localStorage;
  }
});
