/* 弹幕解析器与 GPU 合成器防重叠引擎单测
   跑法：node --test desktop/web/player/danmaku.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const DM = require('./danmaku.js');

function makeFakeStage(w = 1280, h = 720) {
  const vars = {};
  return {
    vars,
    style: {
      setProperty: (k, v) => { vars[k] = v; }
    },
    getBoundingClientRect: () => ({ width: w, height: h })
  };
}

function makeFakeAnim(durMs = 8000, curMs = 0) {
  return {
    currentTime: curMs,
    playbackRate: 1,
    paused: false,
    cancelled: false,
    onfinish: null,
    pause() { this.paused = true; },
    play() { this.paused = false; },
    cancel() { this.cancelled = true; }
  };
}

test('parseDanmakuText 解析 Bilibili XML（含实体解码与去重排序）', () => {
  const xml = '<?xml version="1.0"?><i>'
    + '<d p="12.50,1,25,16777215,0,0,a,1">第二条 &amp; 精彩</d>'
    + '<d p="3.20,5,25,16711680,0,0,b,2">第一条</d>'
    + '<d p="3.50,1,25,16777215,0,0,c,3">第一条</d>'
    + '</i>';
  const list = DM.parseDanmakuText(xml);
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[0], [3.2, 5, 16711680, '第一条']);
  assert.deepStrictEqual(list[1], [12.5, 1, 16777215, '第二条 & 精彩']);
});

test('parseDanmakuText 解析巴哈姆特 JSON 与 DanDanPlay JSON', () => {
  const bah = JSON.stringify({
    data: {
      danmu: [
        { time: 155, position: 0, color: '#FDE53D', text: '巴哈弹幕' },
        { time: 20, position: 1, color: '#FFFFFF', text: '顶部' }
      ]
    }
  });
  const bList = DM.parseDanmakuText(bah);
  assert.strictEqual(bList.length, 2);
  assert.deepStrictEqual(bList[0], [2, 5, 0xFFFFFF, '顶部']);
  assert.deepStrictEqual(bList[1], [15.5, 1, 0xFDE53D, '巴哈弹幕']);

  const dd = JSON.stringify({
    comments: [
      { p: '8.4,4,65280,u1', m: '底部弹幕' }
    ]
  });
  assert.deepStrictEqual(DM.parseDanmakuText(dd), [[8.4, 4, 65280, '底部弹幕']]);
});

test('willScrollCollide 严格阻断入口重叠与长短句全程追尾', () => {
  const W = 1280;
  const gap = 32;
  // 前车刚入场（prog = 0.05），尾部仍在右侧边界内 -> 必然碰撞
  const prevShort = { tw: 120, durMs: 8000, fading: false };
  assert.strictEqual(DM.willScrollCollide(prevShort, 0.05, W, 180, 8.2, gap), true);

  // 前车尾部刚越过安全边距（prog = 0.14），但后车很长（更快的像素速度）会在离场前追尾 -> 阻断
  assert.strictEqual(DM.willScrollCollide(prevShort, 0.14, W, 560, 8.2, gap), true);

  // 前车已走到中后段（prog = 0.55），无论入口还是追尾都安全 -> 放行
  assert.strictEqual(DM.willScrollCollide(prevShort, 0.55, W, 560, 8.2, gap), false);
});

test('antiOverlap 在 1/4 屏密集弹幕爆发时严格不堆叠重叠', () => {
  const stage = makeFakeStage(1280, 720);
  const eng = DM.create(stage);
  eng.setConfig({ enabled: true, area: 0.25, antiOverlap: true });
  eng.paused = false;
  eng.basePos = 10;
  eng.baseWall = performance.now();

  const metrics = eng._layoutMetrics();
  let spawned = 0;
  for (let i = 0; i < 20; i += 1) {
    if (eng._spawn([10, 1, 0xFFFFFF, '同时爆发的密集弹幕内容_' + i], 10)) spawned += 1;
  }
  assert.strictEqual(spawned, metrics.maxLanes, '满轨时应严格等于可用轨道数，绝不随机堆叠');
  const lanesUsed = new Set(eng.active.map((d) => d.lane));
  assert.strictEqual(lanesUsed.size, spawned, '每条在屏弹幕必须位于互不重叠的独立轨道');
  eng.destroy();
});

test('setConfig 平滑重排不清屏、更新 playbackRate 与样式变量，sync 抗抖动不拉扯在屏动画', () => {
  const stage = makeFakeStage(1280, 720);
  const eng = DM.create(stage);
  eng.setConfig({ enabled: true, area: 1.0, speed: 1.0, opacity: 0.85, shieldBottom: false });
  eng.paused = false;
  eng.basePos = 10;
  eng.baseWall = performance.now();

  const aTop = makeFakeAnim(8000, 1500);
  const aLow = makeFakeAnim(8000, 1500);
  const aBot = makeFakeAnim(3800, 500);
  eng.active = [
    { mode: 1, text: '上部滚动', color: '#ffffff', start: 9.0, durMs: 8000, lane: 0, y: 10, tw: 100, node: null, anim: aTop, fading: false, fadeTimer: 0, dead: false },
    { mode: 1, text: '下部滚动', color: '#ffffff', start: 9.0, durMs: 8000, lane: 14, y: 520, tw: 100, node: null, anim: aLow, fading: false, fadeTimer: 0, dead: false },
    { mode: 4, text: '底部固定', color: '#ffffff', start: 9.5, durMs: 3800, lane: 0, y: 670, tw: 100, node: null, anim: aBot, fading: false, fadeTimer: 0, dead: false }
  ];

  // 缩减到 1/4 屏：上部保留、下部平滑进入 fading、底部固定上移 y 坐标，全程不清屏
  eng.setConfig({ area: 0.25 });
  assert.strictEqual(eng.active.length, 3, '切换显示区域不应清空在屏弹幕');
  assert.strictEqual(eng.active[0].fading, false, '区域内滚动弹幕继续运行');
  assert.strictEqual(eng.active[1].fading, true, '超出新区域的滚动弹幕进入淡出');
  assert.ok(eng.active[2].y < 300, '底部固定弹幕应平滑上移到新区域底沿');

  // 调整弹幕速度 & 透明度：直接驱动 WAAPI playbackRate 与 CSS 变量
  eng.setConfig({ speed: 1.4, opacity: 0.65 });
  assert.strictEqual(aTop.playbackRate, 1.4);
  assert.strictEqual(stage.vars['--dm-op'], '0.65');

  // 300ms 轮询小幅抖动（+60ms）：绝不改写运行中动画的 currentTime
  eng.sync(10.06, false, 1.0);
  assert.strictEqual(aTop.currentTime, 1500, '小幅时钟抖动不应拉扯在屏弹幕进度');

  // 暂停与恢复：直接作用于 WAAPI 动画
  eng.sync(10.1, true, 1.0);
  assert.strictEqual(aTop.paused, true);
  eng.sync(10.1, false, 1.0);
  assert.strictEqual(aTop.paused, false);

  // 开启屏蔽底部弹幕：底部固定弹幕淡出，滚动保留
  eng.setConfig({ shieldBottom: true });
  assert.strictEqual(eng.active[2].fading, true);
  assert.strictEqual(eng.active[0].fading, false);

  // 关闭弹幕才清空舞台
  eng.setConfig({ enabled: false });
  assert.strictEqual(eng.active.length, 0);
  eng.destroy();
});

test('hold 在加载起播期阻断提前出弹幕；真正开播时仅放一次且暂停/变速不误判清屏', () => {
  const stage = makeFakeStage(1280, 720);
  const eng = DM.create(stage);
  eng.setConfig({ enabled: true, area: 0.78, antiOverlap: true });

  // 1. 加载阶段先挂起：即使弹幕数据提前到达，也不得在加载页发射弹幕
  eng.hold(0);
  eng.setData([
    [0.05, 1, 0xFFFFFF, '开场第一条'],
    [0.5, 1, 0xFFFFFF, '开场第二条'],
    [330.0, 1, 0xFFFFFF, '续播位置弹幕']
  ], 'bilibili');
  assert.strictEqual(eng.paused, true);
  assert.strictEqual(eng.timer, 0, '加载挂起期间不应启动定时器');
  assert.strictEqual(eng.active.length, 0, '加载挂起期间舞台应保持清空');

  // 2. 续播点对齐后再真起播：直接从 330s 起播，绝不闪出 0s 弹幕
  eng.hold(330.0);
  eng.sync(330.08, false, 1.0);
  assert.strictEqual(eng.paused, false);
  assert.strictEqual(eng.active.length, 1);
  assert.strictEqual(eng.active[0].text, '续播位置弹幕');

  // 3. 持续播放 15s 后暂停再继续：不得因旧 basePos 误判 seek 而清屏
  const keepAnim = makeFakeAnim(8000, 1200);
  eng.active[0].anim = keepAnim;
  eng.basePos = 330.08;
  eng.baseWall = performance.now() - 15000;
  eng.sync(345.08, true, 1.0);
  assert.strictEqual(eng.active.length, 1, '暂停瞬间不得清空在屏弹幕');
  assert.strictEqual(keepAnim.paused, true);
  eng.sync(345.08, true, 1.0);
  assert.strictEqual(eng.active.length, 1, '持续暂停期间时钟已锁住，不得误判 seek 清屏');
  eng.sync(345.08, false, 1.0);
  assert.strictEqual(eng.active.length, 1, '恢复播放不得清屏');
  assert.strictEqual(keepAnim.paused, false);

  // 4. 播放 10s 后切换倍速 1x -> 2x：不得因历史锚点倍乘跳变而清屏
  eng.basePos = 345.08;
  eng.baseWall = performance.now() - 10000;
  eng.sync(355.08, false, 2.0);
  assert.strictEqual(eng.active.length, 1, '切换倍速不得误判 seek 清屏');
  assert.ok(Math.abs(eng.currentPos() - 355.08) < 0.2, '切倍速后估算时间应无缝连续');

  eng.destroy();
});

test('document.hidden 守卫：后台不发射/不读布局，恢复可见按当前播放位置重对齐丢弃隐藏期间旧弹幕', () => {
  const visListeners = [];
  const fakeDoc = {
    hidden: true,
    addEventListener(type, fn) { if (type === 'visibilitychange') visListeners.push(fn); },
    removeEventListener(type, fn) { const i = visListeners.indexOf(fn); if (i >= 0) visListeners.splice(i, 1); }
  };
  global.document = fakeDoc;
  try {
    const stage = makeFakeStage(1280, 720);
    let rectReads = 0;
    const origRect = stage.getBoundingClientRect;
    stage.getBoundingClientRect = () => { rectReads += 1; return origRect(); };

    const eng = DM.create(stage);
    assert.strictEqual(visListeners.length, 1, '创建后应监听 visibilitychange');

    eng.cfg.enabled = true;
    eng.paused = false;
    eng.items = [[10, 1, 0xFFFFFF, '隐藏期间的弹幕']];
    eng.basePos = 10;
    eng.baseWall = performance.now();
    eng.cursor = 0;
    rectReads = 0;

    // 后台：_tick 必须早退，不读布局、不发射、游标不前进
    eng._tick();
    assert.strictEqual(eng.active.length, 0, 'document.hidden 时不得发射弹幕节点');
    assert.strictEqual(eng.cursor, 0, '后台期间游标不得前进');
    assert.strictEqual(rectReads, 0, '后台期间不得读取容器布局');

    // 恢复可见：时间已推进到 100s，隐藏期间的旧弹幕必须被丢弃、不补发
    fakeDoc.hidden = false;
    eng.basePos = 100;
    eng.baseWall = performance.now();
    visListeners.forEach((fn) => fn());
    assert.strictEqual(eng.cursor, eng.items.length, '恢复可见应按当前播放位置重对齐，跳过隐藏期间旧弹幕');
    eng._tick();
    assert.strictEqual(eng.active.length, 0, '恢复可见不得补发隐藏期间的旧弹幕');

    // 销毁：必须移除 visibilitychange 监听
    eng.destroy();
    assert.strictEqual(visListeners.length, 0, 'destroy 应移除 visibilitychange 监听');
  } finally {
    delete global.document;
  }
});
