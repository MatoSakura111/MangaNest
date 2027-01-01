/* ============================================================================
   MangaNest 播放器弹幕引擎 v2（桌面端与纯网页版共用真源）
   ----------------------------------------------------------------------------
   架构（参照 Bilibili Web / weizhenye/Danmaku / ArtPlayer-danmuku 成熟方案）：
     1. 合成器直驱（Web Animations API + CSS transform: translate3d）：
        · 废除全屏 2D Canvas 每帧清屏/描边重绘（4K 全屏 830 万像素每帧拷贝是卡顿元凶）；
        · 每条弹幕是 DOM 对象池复用的轻量 <span>，文字只光栅化一次，横向滚动由
          `el.animate(translate3d)` 交由 GPU 合成器线程按显示器原生刷新率驱动（60/120/144Hz），
          与播放器窗口大小完全解耦，全屏零掉帧、滚动阶段 0 JS 重绘开销；
        · 纵向轨道调整通过独立 CSS `translate` + `opacity` 过渡完成，切显示区域/字号时
          平滑滑移或淡出，绝不清屏闪断；
     2. 严格物理防重叠（weizhenye/Danmaku 双判据 + 两阶段轨道避让）：
        · 滚动弹幕同时校验「尾部已留安全间距」与「追尾时间不早于前车离场」，长短句混排
          数学保证零重叠；
        · 优先避开当前有顶部固定弹幕占据的轨道；满轨时默认丢弃溢出（antiOverlap），
          彻底杜绝 1/4 屏把几十条弹幕随机糊成一团；
     3. 抗抖动时钟同步：
        · 300ms IPC 轮询小幅抖动绝不回拉在屏弹幕的动画进度，仅真正 seek（>1.5s）时重对齐；
        · 倍速/暂停/弹幕速度直接改 `anim.playbackRate` / `anim.pause()`，无缝丝滑；
     4. 内置解析器兼容 Bilibili XML / DanDanPlay JSON / 巴哈姆特 JSON。
   ============================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root, typeof require === 'function' ? require : null);
  } else {
    root.MHDanmaku = factory(root, null);
  }
})(typeof self !== 'undefined' ? self : this, function (root, req) {
  'use strict';

  var Net = req ? req('./danmaku-net.js') : root.MHDanmakuNet;
  var Track = req ? req('./danmaku-track.js') : root.MHDanmakuTrack;
  if (!Net || !Track) throw new Error('MHDanmaku 需要先加载 danmaku-net.js 与 danmaku-track.js');
  var parseDanmakuText = Net.parseDanmakuText, lowerBound = Net.lowerBound;
  var measureTextPx = Track.measureTextPx, calcScrollDurSec = Track.calcScrollDurSec;
  var willScrollCollide = Track.willScrollCollide;
  var CFG_KEY = 'mh_danmaku_cfg_v1';
  var DEF_CFG = {
    enabled: false,
    /* 默认观感：80% 透明、0.8× 速度、70% 字号、避让字幕区域、防重叠开、不屏蔽底部。 */
    opacity: 0.8,
    speed: 0.8,
    fontScale: 0.7,
    area: 0.78,
    shieldBottom: false,
    antiOverlap: true,
    /* 默认弹幕源：auto=全部聚合；dandan/bili/gamer/animeko=优先只用该源（无结果再回退聚合）。 */
    sourcePref: 'auto'
  };
  var DM_SOURCES = ['auto', 'dandan', 'bili', 'gamer', 'animeko'];

  var MAX_POOL = 72;
  var SCHEDULER_MS = 75;

  function clamp(v, lo, hi, def) {
    var n = Number(v);
    if (!isFinite(n)) n = def;
    return Math.max(lo, Math.min(hi, n));
  }

  function loadCfg() {
    var fallback = Object.assign({}, DEF_CFG);
    try {
      if (typeof localStorage === 'undefined') return fallback;
      var raw = localStorage.getItem(CFG_KEY);
      return raw ? normalizeCfg(JSON.parse(raw)) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function normalizeCfg(raw) {
    var r = (raw && typeof raw === 'object') ? raw : {};
    return {
      enabled: !!r.enabled,
      opacity: clamp(r.opacity, 0.2, 1.0, DEF_CFG.opacity),
      speed: clamp(r.speed, 0.6, 1.6, DEF_CFG.speed),
      fontScale: clamp(r.fontScale, 0.7, 1.4, DEF_CFG.fontScale),
      area: clamp(r.area, 0.25, 1.0, DEF_CFG.area),
      shieldBottom: !!r.shieldBottom,
      antiOverlap: r.antiOverlap === undefined ? true : !!r.antiOverlap,
      sourcePref: DM_SOURCES.indexOf(String(r.sourcePref || 'auto')) >= 0 ? String(r.sourcePref || 'auto') : 'auto'
    };
  }

  function saveCfg(cfg) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
      }
    } catch (e) { }
  }


  function Engine(container) {
    this.container = null;
    this.cfg = loadCfg();
    this.items = [];
    this.source = '';
    this.meta = null;
    this.cursor = 0;
    this.active = [];
    this.pool = [];
    this.basePos = 0;
    this.baseWall = 0;
    this.paused = true;
    this.playSpeed = 1.0;
    this.timer = 0;
    this._visHandler = null;
    this.w = 0;
    this.h = 0;
    this.fontPx = 22;
    this.scrollLanes = [];
    this.topLanes = [];
    this.botLanes = [];
    this.attach(container);
  }

  Engine.prototype.attach = function (container) {
    this.container = container || null;
    if (this.container && this.container.style) {
      this._applyStageVars();
    }
    this.resize();
    this._bindVisibility();
    this._syncLoop();
  };

  /** 窗口最小化/后台（音频继续播）时 document.hidden 为真。 */
  Engine.prototype._hidden = function () {
    return typeof document !== 'undefined' && !!document.hidden;
  };

  Engine.prototype._bindVisibility = function () {
    if (typeof document === 'undefined' || !document.addEventListener || this._visHandler) return;
    var self = this;
    this._visHandler = function () { self._onVisibility(); };
    document.addEventListener('visibilitychange', this._visHandler);
  };

  Engine.prototype._unbindVisibility = function () {
    if (typeof document !== 'undefined' && document.removeEventListener && this._visHandler) {
      document.removeEventListener('visibilitychange', this._visHandler);
    }
    this._visHandler = null;
  };

  /** 后台停调度；恢复可见按当前播放位置重对齐游标，丢弃隐藏期间积压的旧弹幕（不补发）。 */
  Engine.prototype._onVisibility = function () {
    if (typeof document === 'undefined') return;
    if (document.hidden) { this._stopLoop(); return; }
    if (!this.container || !this.cfg.enabled || !this.items.length || this.paused) return;
    var nowPos = this.currentPos();
    this.cursor = lowerBound(this.items, Math.max(0, nowPos - 0.12));
    this._syncLoop();
  };

  Engine.prototype._applyStageVars = function () {
    if (!this.container || !this.container.style) return;
    this.container.style.setProperty('--dm-op', String(this.cfg.opacity));
    this.container.style.setProperty('--dm-fs', this.fontPx + 'px');
  };

  Engine.prototype._effectiveRate = function () {
    return Math.max(0.2, Math.min(4.0, (Number(this.playSpeed) || 1) * (Number(this.cfg.speed) || 1)));
  };

  Engine.prototype._layoutMetrics = function () { return Track.layoutMetrics(this); };

  Engine.prototype._itemProgress = function (d, nowPos) {
    if (d.anim && typeof d.anim.currentTime === 'number' && isFinite(d.anim.currentTime) && d.durMs > 0) {
      return Math.max(0, Math.min(1, d.anim.currentTime / d.durMs));
    }
    var rate = this._effectiveRate();
    var elapsedMs = Math.max(0, (nowPos - d.start) * 1000 * (d.mode === 1 ? this.cfg.speed : 1));
    if (d.mode === 1 && !d.anim) {
      elapsedMs = Math.max(0, (nowPos - d.start) * 1000 * rate / Math.max(0.1, this.playSpeed));
    }
    return d.durMs > 0 ? Math.max(0, Math.min(1, elapsedMs / d.durMs)) : 1;
  };

  Engine.prototype._setNodeY = function (d, y) {
    d.y = y;
    if (d.node && d.node.style) {
      d.node.style.translate = '0px ' + Math.round(y) + 'px';
    }
  };

  Engine.prototype._startAnim = function (d, frames, rate, startProgress) {
    if (!d.node || typeof d.node.animate !== 'function') return;
    if (d.anim) {
      try { d.anim.onfinish = null; d.anim.cancel(); } catch (e) { }
      d.anim = null;
    }
    var anim = d.node.animate(frames, { duration: d.durMs, easing: 'linear', fill: 'forwards' });
    anim.playbackRate = rate;
    if (startProgress > 0 && startProgress < 1) {
      anim.currentTime = startProgress * d.durMs;
    }
    if (this.paused) anim.pause();
    var self = this;
    anim.onfinish = function () { self._recycle(d); };
    d.anim = anim;
  };

  Engine.prototype._startScrollAnim = function (d, startProgress) {
    var fromX = Math.round(this.w);
    var toX = -Math.ceil(d.tw + 16);
    this._startAnim(d, [
      { transform: 'translate3d(' + fromX + 'px, 0, 0)' },
      { transform: 'translate3d(' + toX + 'px, 0, 0)' }
    ], this._effectiveRate(), startProgress);
  };

  Engine.prototype._startFixedAnim = function (d, startProgress) {
    this._startAnim(d, [
      { opacity: 0, offset: 0 },
      { opacity: 1, offset: 0.04 },
      { opacity: 1, offset: 0.94 },
      { opacity: 0, offset: 1 }
    ], Math.max(0.25, Number(this.playSpeed) || 1), startProgress);
  };

  Engine.prototype._acquireNode = function () {
    if (!this.container || typeof document === 'undefined' || !this.container.appendChild) return null;
    var node = this.pool.pop();
    if (!node) {
      node = document.createElement('span');
      node.className = 'pddm-i';
      this.container.appendChild(node);
    }
    node.style.display = '';
    node.classList.remove('pddm-fade');
    return node;
  };

  Engine.prototype._clearLane = function (d) {
    if (d.mode === 1 && this.scrollLanes[d.lane] === d) this.scrollLanes[d.lane] = null;
    if (d.mode === 5 && this.topLanes[d.lane] === d) this.topLanes[d.lane] = null;
    if (d.mode === 4 && this.botLanes[d.lane] === d) this.botLanes[d.lane] = null;
  };

  Engine.prototype._unfade = function (d) {
    if (!d.fading) return;
    d.fading = false;
    if (d.fadeTimer) { clearTimeout(d.fadeTimer); d.fadeTimer = 0; }
    if (d.node) d.node.classList.remove('pddm-fade');
  };

  Engine.prototype._recycle = function (d) {
    if (!d || d.dead) return;
    d.dead = true;
    if (d.fadeTimer) { clearTimeout(d.fadeTimer); d.fadeTimer = 0; }
    if (d.anim) {
      try { d.anim.onfinish = null; d.anim.cancel(); } catch (e) { }
      d.anim = null;
    }
    this._clearLane(d);
    var idx = this.active.indexOf(d);
    if (idx >= 0) this.active.splice(idx, 1);
    if (d.node) {
      var n = d.node;
      d.node = null;
      n.className = 'pddm-i';
      n.style.display = 'none';
      n.style.transform = '';
      n.style.translate = '';
      if (this.pool.length < MAX_POOL) {
        this.pool.push(n);
      } else if (n.parentNode) {
        n.parentNode.removeChild(n);
      }
    }
  };

  Engine.prototype._fadeOutItem = function (d) {
    if (!d || d.dead || d.fading) return;
    d.fading = true;
    this._clearLane(d);
    if (d.node) {
      var self = this;
      if (d.mode !== 1 && d.anim && typeof d.node.animate === 'function') {
        try { d.anim.onfinish = null; d.anim.cancel(); } catch (e) { }
        d.anim = d.node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease', fill: 'forwards' });
        d.anim.onfinish = function () { self._recycle(d); };
      } else {
        d.node.classList.add('pddm-fade');
        d.fadeTimer = setTimeout(function () { self._recycle(d); }, 250);
      }
    }
  };

  /** 按当前轨道布局落位：越界淡出，正常项按 opts 恢复淡入/重启滚动。 */
  Engine.prototype._layoutActive = function (d, m, opts) {
    if (d.dead) return;
    if (d.mode === 1) {
      if (d.lane >= m.maxLanes) { this._fadeOutItem(d); return; }
      if (opts.unfade) this._unfade(d);
      this._setNodeY(d, m.padTop + d.lane * m.lineH);
      if (opts.restartScroll) {
        d.durMs = Math.round(calcScrollDurSec(this.w, d.tw) * 1000);
        this._startScrollAnim(d, opts.progress);
      }
    } else if (d.mode === 5) {
      if (d.lane >= m.maxFixed) { this._fadeOutItem(d); return; }
      if (opts.unfade) this._unfade(d);
      this._setNodeY(d, m.padTop + d.lane * m.lineH);
    } else if (d.mode === 4) {
      if (this.cfg.shieldBottom || d.lane >= m.maxFixed) { this._fadeOutItem(d); return; }
      if (opts.unfade) this._unfade(d);
      this._setNodeY(d, m.padTop + m.usableH - (d.lane + 1) * m.lineH);
    }
  };

  Engine.prototype.resize = function () {
    if (!this.container || typeof this.container.getBoundingClientRect !== 'function') return;
    var r = this.container.getBoundingClientRect();
    var cw = Math.max(1, Math.round(r.width));
    var ch = Math.max(1, Math.round(r.height));
    var sizeChanged = (cw !== this.w || ch !== this.h);
    this.w = cw;
    this.h = ch;
    var nextFont = Math.max(16, Math.min(34, Math.round(Math.max(ch * 0.040, 18) * this.cfg.fontScale)));
    var fontChanged = (nextFont !== this.fontPx);
    this.fontPx = nextFont;
    this._applyStageVars();

    if ((sizeChanged || fontChanged) && this.active.length) {
      var nowPos = this.currentPos();
      var m = this._layoutMetrics();
      for (var i = 0; i < this.active.length; i += 1) {
        var d = this.active[i];
        if (d.dead) continue;
        var prog = this._itemProgress(d, nowPos);
        if (fontChanged) d.tw = measureTextPx(d.text, this.fontPx);
        this._layoutActive(d, m, { unfade: false, restartScroll: sizeChanged || fontChanged, progress: prog });
      }
    }
  };

  /** 平滑重排在屏弹幕（修改区域/速度/字号/透明度/底部屏蔽/防重叠时绝不清屏）。 */
  Engine.prototype._reflowActive = function (prevCfg, nowPos) {
    this._applyStageVars();
    var m = this._layoutMetrics();
    var rateChanged = Math.abs(prevCfg.speed - this.cfg.speed) > 0.001;
    var fontChanged = Math.abs(prevCfg.fontScale - this.cfg.fontScale) > 0.001;
    var newRate = this._effectiveRate();

    if (this.scrollLanes.length > m.maxLanes) this.scrollLanes.length = m.maxLanes;
    if (this.topLanes.length > m.maxFixed) this.topLanes.length = m.maxFixed;
    if (this.botLanes.length > m.maxFixed) this.botLanes.length = m.maxFixed;

    var snapshot = this.active.slice();
    for (var i = 0; i < snapshot.length; i += 1) {
      var d = snapshot[i];
      if (d.dead) continue;
      if (fontChanged) d.tw = measureTextPx(d.text, this.fontPx);
      if (d.mode === 1 && rateChanged && d.anim) d.anim.playbackRate = newRate;
      this._layoutActive(d, m, { unfade: true, restartScroll: false });
    }
  };

  Engine.prototype.setConfig = function (patch) {
    var prev = Object.assign({}, this.cfg);
    this.cfg = normalizeCfg(Object.assign({}, this.cfg, patch || {}));
    saveCfg(this.cfg);
    this.fontPx = Math.max(16, Math.min(34, Math.round(Math.max((this.h || 360) * 0.040, 18) * this.cfg.fontScale)));
    this._applyStageVars();

    if (!this.cfg.enabled) {
      this.clearStage();
      this._stopLoop();
      return this.cfg;
    }
    var nowPos = this.currentPos();
    if (!prev.enabled) {
      this.seek(nowPos);
      this._syncLoop();
    } else {
      this._reflowActive(prev, nowPos);
      this._syncLoop();
    }
    return this.cfg;
  };

  Engine.prototype.setData = function (items, source, meta) {
    this.items = Array.isArray(items) ? items : [];
    this.source = String(source || '');
    this.meta = meta || null;
    this.seek(this.currentPos());
    this._syncLoop();
  };

  Engine.prototype.clearData = function () {
    this.items = [];
    this.source = '';
    this.meta = null;
    this.cursor = 0;
    this.clearStage();
    this._stopLoop();
  };

  /** 挂起弹幕并清场（加载/起播/切集/换源前调用，确保画面真正播放前不出弹幕）。 */
  Engine.prototype.hold = function (pos) {
    var p = Math.max(0, Number(pos) || 0);
    this.paused = true;
    this.basePos = p;
    this.baseWall = performance.now();
    this.clearStage();
    this._stopLoop();
    this.cursor = lowerBound(this.items, Math.max(0, p - 0.12));
  };

  Engine.prototype.clearStage = function () {
    var list = this.active.slice();
    for (var i = 0; i < list.length; i += 1) {
      this._recycle(list[i]);
    }
    this.active = [];
    this.scrollLanes = [];
    this.topLanes = [];
    this.botLanes = [];
  };

  Engine.prototype.currentPos = function () {
    if (this.paused || !this.baseWall) return this.basePos;
    var dt = Math.max(0, (performance.now() - this.baseWall) / 1000);
    return this.basePos + dt * this.playSpeed;
  };

  Engine.prototype.seek = function (pos) {
    var p = Math.max(0, Number(pos) || 0);
    this.basePos = p;
    this.baseWall = performance.now();
    this.clearStage();
    this.cursor = lowerBound(this.items, Math.max(0, p - 0.12));
  };

  /** 抗抖动状态同步：小偏差只温和修正发弹幕时钟，绝不拉扯在屏 GPU 动画。 */
  Engine.prototype.sync = function (pos, paused, speed) {
    var p = Math.max(0, Number(pos) || 0);
    var sp = (isFinite(Number(speed)) && Number(speed) > 0.1) ? Number(speed) : 1.0;
    var nowWall = performance.now();
    var est = this.currentPos();
    var wasPaused = this.paused;
    var prevSpeed = this.playSpeed;
    var nextPaused = !!paused;

    // 暂停态或倍速变化前锁定当前估算时钟，防止 basePos 滞留在历史锚点引发误判 seek 清屏
    if (wasPaused !== nextPaused || Math.abs(prevSpeed - sp) > 0.01) {
      this.basePos = this.baseWall ? est : p;
      this.baseWall = nowWall;
      est = this.basePos;
    }
    this.paused = nextPaused;
    this.playSpeed = sp;

    if (this.paused && !this.active.length) {
      // 尚未开播或舞台为空时的等待/暂停态：直接对齐目标位置与游标
      this.basePos = p;
      this.baseWall = nowWall;
      this.cursor = lowerBound(this.items, Math.max(0, p - 0.12));
    } else if (wasPaused && !this.paused && !this.active.length) {
      // 首次进入真正播放（或空舞台恢复）：直接锚定当前画面时间，避免重放或漏掉开头弹幕
      this.basePos = p;
      this.baseWall = nowWall;
      this.cursor = lowerBound(this.items, Math.max(0, p - 0.18));
    } else if (Math.abs(p - est) > 1.5) {
      this.seek(p);
    } else if (!this.paused && (Math.abs(p - est) > 0.25 || !this.baseWall)) {
      this.basePos = this.baseWall ? (est + (p - est) * 0.35) : p;
      this.baseWall = nowWall;
    }

    if (wasPaused !== this.paused) {
      for (var i = 0; i < this.active.length; i += 1) {
        var d = this.active[i];
        if (!d.anim) continue;
        try {
          if (this.paused) d.anim.pause();
          else d.anim.play();
        } catch (e) { }
      }
      this._syncLoop();
    } else if (!this.paused && this.cfg.enabled && this.items.length && !this.timer) {
      this._syncLoop();
    }

    if (Math.abs(prevSpeed - this.playSpeed) > 0.01) {
      var scrollRate = this._effectiveRate();
      var fixedRate = Math.max(0.25, this.playSpeed);
      for (var j = 0; j < this.active.length; j += 1) {
        var it = this.active[j];
        if (!it.anim) continue;
        try {
          it.anim.playbackRate = it.mode === 1 ? scrollRate : fixedRate;
        } catch (e) { }
      }
    }
  };

  Engine.prototype._syncLoop = function () {
    var want = !!(this.container && this.cfg.enabled && this.items.length && !this.paused && !this._hidden());
    if (want && !this.timer) {
      var self = this;
      this._tick();
      this.timer = setInterval(function () { self._tick(); }, SCHEDULER_MS);
    } else if (!want) {
      this._stopLoop();
    }
  };

  Engine.prototype._stopLoop = function () {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
    }
  };

  Engine.prototype.destroy = function () {
    this._unbindVisibility();
    this._stopLoop();
    this.clearData();
    for (var i = 0; i < this.pool.length; i += 1) {
      var n = this.pool[i];
      if (n && n.parentNode) n.parentNode.removeChild(n);
    }
    this.pool = [];
    this.container = null;
  };

  Engine.prototype._hasActiveTopOnLane = function (lane, nowPos) {
    return Track.hasActiveTopOnLane(this, lane, nowPos);
  };
  Engine.prototype._pickScrollLane = function (m, textW, durSec, nowPos) {
    return Track.pickScrollLane(this, m, textW, durSec, nowPos);
  };
  Engine.prototype._spawn = function (item, nowPos) {
    return Track.spawn(this, item, nowPos);
  };

  Engine.prototype._tick = function () {
    if (!this.container || !this.cfg.enabled || this.paused) return;
    /* 窗口最小化/后台（音频仍在播）：不做布局读取与发射；恢复可见由 visibilitychange 重对齐。 */
    if (this._hidden()) return;
    if (this.w < 4 || this.h < 4) this.resize();
    var nowPos = this.currentPos();

    // 清理无 WAAPI 环境或已完成但未回调的过期弹幕
    for (var i = this.active.length - 1; i >= 0; i -= 1) {
      var d = this.active[i];
      if (d.dead) { this.active.splice(i, 1); continue; }
      if (!d.anim && this._itemProgress(d, nowPos) >= 1) {
        this._recycle(d);
      }
    }

    // 单拍发射限流（避免同一时间戳扎堆瞬间占满所有轨道）
    var spawnLimit = 8;
    while (this.cursor < this.items.length && this.items[this.cursor][0] <= nowPos) {
      var it = this.items[this.cursor++];
      if (nowPos - it[0] <= 1.2 && spawnLimit > 0) {
        if (this._spawn(it, nowPos)) spawnLimit -= 1;
      }
    }
  };

  return {
    create: function (container) { return new Engine(container); },
    parseDanmakuText: parseDanmakuText,
    willScrollCollide: willScrollCollide,
    loadCfg: loadCfg,
    DEF_CFG: DEF_CFG
  };
});
