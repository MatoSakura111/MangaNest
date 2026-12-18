/* ============================================================================
   MangaNest 播放器键盘状态机
   ----------------------------------------------------------------------------
   只做一件事：把 ← / → 的原始 keydown/keyup 变成四种动作
     · seek（单击，3s 起步；700ms 内连按走平滑指数 S 曲线递增，按视频总时长 3% 封顶且终点斜率为 0）
     · hold（起手未达连按阈值时按住 350ms 进入：→ 真 2×，← 倒放）
     · fast_seek（连按达到阈值后再按住 350ms，不触发倍速而是沿同一条曲线持续更快地快进/快退，直到斜率为 0 封顶）
     · hold_end（松手结束倍速/倒放）
   其它键（空格、J/K/L、F、Esc…）不在这里 —— 它们没有"按住/单击"的二义性，
   留在 player-dock.js 里直连更简单。

   状态图：
     Idle --keydown--> TapPending(dir)
       --350ms (count < FAST_HOLD_AT, !paused)--> Holding(dir) --keyup--> HoldEnd(dir)
       --350ms (count >= FAST_HOLD_AT)--> FastSeeking(dir) --280ms--> Seek(dir, stepFor(n, dur), fast=true)
       --keyup--> emit Seek(dir, stepFor(n, dur))
   ============================================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.MHInput = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TAP_MS = 350;          /* 按住多久进入长按 */
  var CHAIN_MS = 700;        /* 连按累加窗口 */
  var BASE_STEP = 3;         /* 起步步长（秒） */
  var FAST_HOLD_AT = 3;      /* 连按达该次数后再按住：不触发加速播放，转为持续加速快进/快退 */
  var FAST_TICK_MS = 250;    /* 持续加速快进的脉冲间隔（ms，配合关键帧实时出画） */
  var RAMP_STEPS = 10;       /* 递进到零斜率平台所需的阶数（第 1+RAMP_STEPS 阶封顶） */
  var CAP_RATIO = 0.016;     /* 平台封顶占视频总时长的比例（1.6%，较旧版放缓约 40%） */
  var MAX_CAP = 108;         /* 超长视频单步封顶上限（秒） */
  var DEFAULT_DUR = 1440;    /* 尚未拿到总时长时的参考时长（24 分钟） */
  var CURVE_ALPHA = 0.35;    /* 平滑指数 S 曲线混合权重（保证 u=1 处导数严格为 0） */

  function dirOf(key) {
    if (key === 'ArrowLeft' || key === 'Left') return -1;
    if (key === 'ArrowRight' || key === 'Right') return 1;
    return 0;
  }

  /** 根据视频总时长计算零斜率封顶步长（总时长 3%，下限 BASE_STEP，上限 MAX_CAP）。 */
  function capFor(duration) {
    var d = (typeof duration === 'number' && isFinite(duration) && duration > 0)
      ? duration : DEFAULT_DUR;
    return Math.max(BASE_STEP, Math.min(MAX_CAP, d * CAP_RATIO));
  }

  /** 3s 起步的平滑指数 S 曲线：n=1 严格为 3s，随 n 平滑递增，
   *  到达 n >= 1 + RAMP_STEPS 时达到 capFor(duration) 且导数（斜率）严格为 0。 */
  function stepFor(n, duration) {
    var k = Math.max(1, Number(n) || 1);
    var cap = capFor(duration);
    if (k <= 1 || cap <= BASE_STEP) return BASE_STEP;
    var u = Math.min(1, (k - 1) / RAMP_STEPS);
    var w = CURVE_ALPHA * (2 * u - u * u) + (1 - CURVE_ALPHA) * (3 * u * u - 2 * u * u * u);
    return Math.max(BASE_STEP, Math.round(BASE_STEP * Math.pow(cap / BASE_STEP, w)));
  }

  function Machine() {
    this.state = 'idle';   /* idle | tap | hold | fast_seek */
    this.dir = 0;
    this.downAt = 0;
    this.lastTapAt = 0;
    this.lastFastAt = 0;
    this.lastDir = 0;
    this.count = 0;
    this.total = 0;
    this.duration = 0;
    this.paused = false;
    this.blocked = false;
  }

  /** 同步当前视频总时长（秒），用于计算平滑曲线的零斜率封顶步长。 */
  Machine.prototype.setDuration = function (sec) {
    var d = Number(sec);
    this.duration = (isFinite(d) && d > 0) ? d : 0;
  };

  /** 暂停时不做倍速长按：对暂停的画面"2× 播放"没有意义，低连按长按只做步进。 */
  Machine.prototype.setPaused = function (on) {
    this.paused = !!on;
    if (this.paused && this.state === 'hold') {
      var d = this.dir;
      this.state = 'idle';
      this.dir = 0;
      return [{ type: 'hold_end', dir: d }];
    }
    return [];
  };

  /** 拖动进度条 / 打开模态时屏蔽按键（避免拖拽中触发 seek）。 */
  Machine.prototype.setBlocked = function (on) {
    var out = [];
    if (on) out = this.reset();
    this.blocked = !!on;
    return out;
  };

  Machine.prototype.keydown = function (key, now) {
    var d = dirOf(key);
    if (!d || this.blocked) return [];
    if (this.state === 'hold' || this.state === 'fast_seek') {
      /* 长按或持续快进中又按下另一个方向：先收掉当前态，再当作新的一拍。 */
      if (d === this.dir) return [];
      var out = this.reset();
      return out.concat(this.keydown(key, now));
    }
    if (this.state === 'tap') {
      if (d === this.dir) return []; /* 系统 repeat / 同键重入：吞掉 */
      /* 左右混按：把上一拍结算掉（它已经按下过，算一次单击）。 */
      var prev = this._settle(now);
      return prev.concat(this._begin(d, now));
    }
    return this._begin(d, now);
  };

  Machine.prototype._begin = function (d, now) {
    if (d !== this.lastDir || now - this.lastTapAt > CHAIN_MS) {
      this.count = 0;
      this.total = 0;
    }
    this.count += 1;
    this.state = 'tap';
    this.dir = d;
    this.downAt = now;
    return [];
  };

  Machine.prototype._emitSeek = function (d, fast) {
    var step = stepFor(this.count, this.duration);
    var delta = d * step;
    this.total += delta;
    var act = { type: 'seek', dir: d, delta: delta, total: this.total, count: this.count };
    if (fast) act.fast = true;
    return act;
  };

  /** 把 TapPending 结算成一次单击（不进入 hold / fast_seek）。 */
  Machine.prototype._settle = function (now) {
    if (this.state !== 'tap') return [];
    var d = this.dir;
    this.state = 'idle';
    this.dir = 0;
    this.lastDir = d;
    this.lastTapAt = now;
    return [this._emitSeek(d, false)];
  };

  Machine.prototype.keyup = function (key, now) {
    var d = dirOf(key);
    if (!d) return [];
    if (this.state === 'tap' && d === this.dir) {
      return this._settle(now);
    }
    if (this.state === 'hold' && d === this.dir) {
      this.state = 'idle';
      this.dir = 0;
      this.count = 0;
      this.total = 0;
      this.lastTapAt = 0;
      return [{ type: 'hold_end', dir: d }];
    }
    if (this.state === 'fast_seek' && d === this.dir) {
      /* 结束持续快进后归零计数，方便松手后立即轻按 ±3s 精调位置，并通知宿主恢复插帧。 */
      this.state = 'idle';
      this.dir = 0;
      this.count = 0;
      this.total = 0;
      this.lastTapAt = 0;
      this.lastFastAt = 0;
      return [{ type: 'fast_seek_end', dir: d }];
    }
    return [];
  };

  /** 由 30ms 的定时器驱动：超过 350ms 时按连按次数决定进 hold 或 fast_seek；
   *  fast_seek 期间每 FAST_TICK_MS 沿曲线发射下一次递增 seek。 */
  Machine.prototype.tick = function (now) {
    if (this.blocked) return [];
    if (this.state === 'tap') {
      if (now - this.downAt < TAP_MS) return [];
      if (this.count >= FAST_HOLD_AT) {
        this.state = 'fast_seek';
        this.lastFastAt = now;
        return [this._emitSeek(this.dir, true)];
      }
      if (this.paused) return [];
      this.state = 'hold';
      return [{ type: 'hold', dir: this.dir }];
    }
    if (this.state === 'fast_seek') {
      if (now - this.lastFastAt < FAST_TICK_MS) return [];
      this.lastFastAt = now;
      this.count += 1;
      return [this._emitSeek(this.dir, true)];
    }
    return [];
  };

  /** 失焦 / 关播放器：把按住的状态收干净（否则 mpv 会一直 2× 或一直倒放）。 */
  Machine.prototype.reset = function () {
    var out = [];
    if (this.state === 'hold') out.push({ type: 'hold_end', dir: this.dir });
    else if (this.state === 'fast_seek') out.push({ type: 'fast_seek_end', dir: this.dir });
    this.state = 'idle';
    this.dir = 0;
    this.count = 0;
    this.total = 0;
    this.lastTapAt = 0;
    this.lastFastAt = 0;
    this.lastDir = 0;
    return out;
  };

  Machine.prototype.snapshot = function () {
    return {
      state: this.state,
      dir: this.dir,
      count: this.count,
      total: this.total,
      duration: this.duration,
      paused: this.paused,
      blocked: this.blocked
    };
  };

  return {
    create: function () { return new Machine(); },
    Machine: Machine,
    dirOf: dirOf,
    capFor: capFor,
    stepFor: stepFor,
    TAP_MS: TAP_MS,
    CHAIN_MS: CHAIN_MS,
    STEP: BASE_STEP,
    BASE_STEP: BASE_STEP,
    FAST_HOLD_AT: FAST_HOLD_AT,
    FAST_TICK_MS: FAST_TICK_MS,
    RAMP_STEPS: RAMP_STEPS,
    CAP_RATIO: CAP_RATIO
  };
});
