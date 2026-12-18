/* MangaNest 弹幕轨道/布局/发射（danmaku.js 子模块；依赖 danmaku-net.js）。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(typeof require === 'function' ? require('./danmaku-net.js') : null);
  } else {
    root.MHDanmakuTrack = factory(root.MHDanmakuNet);
  }
})(typeof self !== 'undefined' ? self : this, function (Net) {
  'use strict';
  if (!Net) throw new Error('danmaku-track.js 需要先加载 danmaku-net.js');
  var colorCss = Net.colorCss;
  var FIXED_LIFE_SEC = 3.8;
  var FONT_FAMILY = '"Segoe UI Variable","PingFang SC","Microsoft YaHei","Noto Sans SC",sans-serif';

  /** 离屏 1×1 Canvas 专用于零重排文字测宽（绝不挂载到 DOM，也不绘制整屏像素）。 */
  var _measureCtx = null;
  function measureTextPx(text, fontPx) {
    if (typeof document !== 'undefined' && !_measureCtx) {
      try {
        var c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        _measureCtx = c.getContext('2d');
      } catch (e) { _measureCtx = null; }
    }
    if (_measureCtx) {
      _measureCtx.font = '600 ' + fontPx + 'px ' + FONT_FAMILY;
      return Math.ceil(_measureCtx.measureText(text).width) + 6;
    }
    var w = 0;
    for (var i = 0; i < text.length; i += 1) {
      w += text.charCodeAt(i) > 255 ? fontPx : fontPx * 0.58;
    }
    return Math.ceil(w) + 6;
  }

  /** 统一计算滚动弹幕基准时长（秒，rate=1.0）：随屏宽比例自适应，小窗与 4K 全屏观感一致。 */
  function calcScrollDurSec(stageW, textW) {
    var ratio = textW / Math.max(320, stageW);
    return Math.max(6.8, Math.min(11.5, 7.6 + ratio * 3.6));
  }

  /**
   * 严格双判据碰撞检测（参照 weizhenye/Danmaku `willCollide`）：
   *   1) 入口间距：前车尾部必须已进入屏幕左侧至少 `gapPx`；
   *   2) 全程不追尾：前车离场剩余时间 <= 新弹幕头部到达左侧安全边的时间。
   * 两项均在动画本地时间下计算，与当前倍速/弹幕速度完全解耦。
   */
  function willScrollCollide(prev, prevProg, stageW, newTextW, newDurSec, gapPx) {
    if (!prev || prev.fading) return false;
    var p = Math.max(0, Math.min(1, prevProg));
    if (p >= 1) return false;
    var prevTotal = stageW + prev.tw;
    var prevTailX = stageW - prevTotal * p + prev.tw;
    if (prevTailX > stageW - gapPx) return true;
    var prevRemSec = (1 - p) * (prev.durMs / 1000);
    var newArriveSec = newDurSec * Math.max(0, stageW - gapPx) / Math.max(1, stageW + newTextW);
    return prevRemSec > newArriveSec;
  }

  function layoutMetrics(engine) {
    var fpx = engine.fontPx || 22;
    var lineH = Math.round(fpx * 1.42);
    var padTop = 10;
    var usableH = Math.max(lineH * 2, Math.floor((engine.h || 360) * engine.cfg.area) - padTop);
    var maxLanes = Math.max(2, Math.floor(usableH / lineH));
    var maxFixed = Math.min(maxLanes, Math.max(2, Math.floor(maxLanes * 0.65)), 6);
    var gapPx = Math.max(28, Math.round(fpx * 1.35));
    return { fpx: fpx, lineH: lineH, padTop: padTop, usableH: usableH, maxLanes: maxLanes, maxFixed: maxFixed, gapPx: gapPx };
  }

  function hasActiveTopOnLane(engine, lane, nowPos) {
    var topItem = engine.topLanes[lane];
    if (!topItem || topItem.dead || topItem.fading) return false;
    return engine._itemProgress(topItem, nowPos) < 0.96;
  }

  function pickScrollLane(engine, m, textW, durSec, nowPos) {
    // Pass 1：优先选无碰撞且当前无顶部固定弹幕占据的轨道
    for (var pass = 0; pass < 2; pass += 1) {
      for (var r = 0; r < m.maxLanes; r += 1) {
        if (pass === 0 && engine._hasActiveTopOnLane(r, nowPos)) continue;
        var prev = engine.scrollLanes[r];
        if (!prev || prev.dead || prev.fading) return r;
        var prevProg = engine._itemProgress(prev, nowPos);
        if (!willScrollCollide(prev, prevProg, engine.w, textW, durSec, m.gapPx)) {
          return r;
        }
      }
    }
    if (engine.cfg.antiOverlap) return -1;
    if (engine.active.length >= 64) return -1;
    // 防重叠关闭时：找已走得最远（拥挤度最低）的轨道，而不是随机乱叠
    var bestLane = 0;
    var bestProg = -1;
    for (var k = 0; k < m.maxLanes; k += 1) {
      var cur = engine.scrollLanes[k];
      var cp = cur ? engine._itemProgress(cur, nowPos) : 1;
      if (cp > bestProg) { bestProg = cp; bestLane = k; }
    }
    return bestLane;
  }

  function spawn(engine, item, nowPos) {
    if (engine.w < 40 || engine.h < 40) return false;
    var mode = item[1];
    if (mode === 4 && engine.cfg.shieldBottom) return false;
    var text = item[3];
    var m = engine._layoutMetrics();
    var tw = measureTextPx(text, m.fpx);

    if (mode === 4 || mode === 5) {
      var lanes = mode === 5 ? engine.topLanes : engine.botLanes;
      var slot = -1;
      for (var k = 0; k < m.maxFixed; k += 1) {
        var prevF = lanes[k];
        if (!prevF || prevF.dead || prevF.fading || engine._itemProgress(prevF, nowPos) >= 0.98) {
          slot = k;
          break;
        }
      }
      if (slot < 0) return false;
      var y = mode === 5
        ? (m.padTop + slot * m.lineH)
        : (m.padTop + m.usableH - (slot + 1) * m.lineH);
      var nodeF = engine._acquireNode();
      var objF = {
        mode: mode, text: text, color: colorCss(item[2]),
        start: nowPos, durMs: FIXED_LIFE_SEC * 1000,
        lane: slot, y: y, tw: tw, node: nodeF, anim: null,
        fading: false, fadeTimer: 0, dead: false
      };
      if (nodeF) {
        nodeF.className = 'pddm-i pddm-fix';
        nodeF.textContent = text;
        nodeF.style.color = objF.color;
        engine._setNodeY(objF, y);
        engine._startFixedAnim(objF, 0);
      }
      lanes[slot] = objF;
      engine.active.push(objF);
      return true;
    }

    var durSec = calcScrollDurSec(engine.w, tw);
    var lane = engine._pickScrollLane(m, tw, durSec, nowPos);
    if (lane < 0) return false;

    var laneY = m.padTop + lane * m.lineH;
    var node = engine._acquireNode();
    var obj = {
      mode: 1, text: text, color: colorCss(item[2]),
      start: nowPos, durMs: Math.round(durSec * 1000),
      lane: lane, y: laneY, tw: tw, node: node, anim: null,
      fading: false, fadeTimer: 0, dead: false
    };
    if (node) {
      node.className = 'pddm-i pddm-scroll';
      node.textContent = text;
      node.style.color = obj.color;
      engine._setNodeY(obj, laneY);
      engine._startScrollAnim(obj, 0);
    }
    engine.scrollLanes[lane] = obj;
    engine.active.push(obj);
    return true;
  }

  return {
    measureTextPx: measureTextPx, calcScrollDurSec: calcScrollDurSec,
    willScrollCollide: willScrollCollide, layoutMetrics: layoutMetrics,
    hasActiveTopOnLane: hasActiveTopOnLane, pickScrollLane: pickScrollLane, spawn: spawn
  };
});
