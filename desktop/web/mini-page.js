/* 独立小窗页控制器：仅由 mini.html 加载（body.miniwin）；主页面不再加载本脚本。
   只渲染控件、转发宿主命令，不承载播放器 DOM；顶层 projectResize 导出供单测直接加载。 */
(function () {
  'use strict';
  var MINI_W = 320, MINI_H = 180, MINI_MIN_W = 160;
  var RATIO = MINI_H / MINI_W;

  /* 纯函数：沿 16:9 对角线最小二乘投影位移，按工作区上限与最小宽夹取，左上锚点由宿主保持。 */
  function projectResize(startW, dx, dy, maxW) {
    var dw = (dx + RATIO * dy) / (1 + RATIO * RATIO);
    var cap = Number(maxW);
    if (!isFinite(cap) || cap < MINI_MIN_W) cap = 4096;
    var w = Math.max(MINI_MIN_W, Math.min(cap, Math.round((startW || MINI_W) + dw)));
    return { w: w, h: Math.round(w * RATIO) };
  }
  window.MHMINI_PAGE = { projectResize: projectResize };

  if (typeof document === 'undefined' || !document.body || !document.body.classList.contains('miniwin')) return;

  var ICON = {
    play: '<svg viewBox="0 0 16 16"><path d="M4.6 3.1 12.4 8l-7.8 4.9Z" fill="currentColor" stroke="none"/></svg>',
    pause: '<svg viewBox="0 0 16 16"><path d="M5.1 3.2v9.6M10.9 3.2v9.6" stroke-width="2"/></svg>'
  };

  function $(id) { return document.getElementById(id); }
  function call(name, arg) {
    var api = window.manganest && window.manganest.api;
    var fn = api && typeof api[name] === 'function' ? api[name] : null;
    if (!fn) return Promise.resolve(null);
    try {
      var r = arg === undefined ? fn() : fn(arg);
      return Promise.resolve(r).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }
  function cmd(action) { return call('mh_player_mini_cmd', action); }

  /* ------------------------------------------------------------ 控件按钮 */
  var playBtn = $('pdMiniPlay');
  var autoBtn = $('pdMiniAuto');
  var restoreBtn = $('pdMiniRestore');
  var closeBtn = $('pdMiniClose');
  if (playBtn) playBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('toggle'); };
  /* pdMini 唯一真源在主窗 S.pdMiniCfg：点击只发意图，不本地预翻状态。 */
  if (autoBtn) autoBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('toggleAuto'); };
  if (restoreBtn) restoreBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('restore'); };
  if (closeBtn) closeBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('close'); };

  function paintAuto(on) {
    if (!autoBtn || typeof on !== 'boolean') return;
    autoBtn.classList.toggle('on', on);
    autoBtn.title = on ? '切标签使用小窗：开' : '切标签使用小窗：关';
    autoBtn.setAttribute('aria-label', autoBtn.title);
  }

  /* ------------------------------------------------------ 播放/开关状态同步 */
  var lastPaused = null;
  function paintPlay(paused) {
    if (!playBtn || paused === lastPaused) return;
    lastPaused = paused;
    playBtn.innerHTML = paused ? ICON.play : ICON.pause;
    playBtn.setAttribute('aria-label', paused ? '播放' : '暂停');
  }
  function pollState() {
    if (document.hidden) return;
    call('mh_player_state').then(function (s) {
      if (!s || typeof s !== 'object') return;
      var paused = s.phase === 'paused' || s.phase === 'error' || s.ended === true;
      if (!s.phase && typeof s.paused === 'boolean') paused = s.paused;
      paintPlay(paused);
      paintAuto(s.pdMini);
    });
  }
  pollState();
  setInterval(pollState, 500);

  /* ------------------------------------------------------------- 拖动窗口 */
  var grip = $('pdMiniGrip');
  if (grip) {
    grip.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      if (ev.stopPropagation) ev.stopPropagation();
      call('mh_player_mini_drag');
    });
  }

  /* -------------------------------------------- 右下角拖边缩放（latest-wins） */
  var rs = $('pdMiniRs');
  if (rs) {
    var rsDrag = null, rsRaf = 0;
    var rsSeq = 0, rsInFlight = false, rsPending = null, rsLastSent = null, maxW = 0;
    function flushResize() {
      if (rsInFlight || !rsPending) return;
      var target = rsPending;
      rsPending = null;
      if (rsLastSent && rsLastSent.w === target.w && rsLastSent.h === target.h) return;
      rsInFlight = true;
      rsLastSent = target;
      var seq = ++rsSeq;
      call('mh_player_mini_resize', { w: target.w, h: target.h, seq: seq }).then(function (r) {
        rsInFlight = false;
        if (r && typeof r.maxW === 'number' && isFinite(r.maxW) && r.maxW >= MINI_MIN_W) maxW = r.maxW;
        flushResize();
      });
    }
    function scheduleResize(target) {
      rsPending = target;
      flushResize();
    }
    function endResize(ev) {
      if (!rsDrag || (ev && ev.pointerId !== undefined && ev.pointerId !== rsDrag.id)) return;
      var d = rsDrag, id = rsDrag.id;
      rsDrag = null;
      if (rsRaf) { cancelAnimationFrame(rsRaf); rsRaf = 0; }
      try { if (rs.hasPointerCapture && rs.hasPointerCapture(id)) rs.releasePointerCapture(id); } catch (e) { }
      scheduleResize({ w: d.w, h: d.h });
    }
    rs.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      if (ev.stopPropagation) ev.stopPropagation();
      var w0 = window.innerWidth || MINI_W;
      var h0 = projectResize(w0, 0, 0, maxW).h;
      rsDrag = { id: ev.pointerId, sx: ev.screenX, sy: ev.screenY, w0: w0, w: w0, h: h0 };
      rsLastSent = null;
      try { rs.setPointerCapture(ev.pointerId); } catch (e) { }
    });
    rs.addEventListener('pointermove', function (ev) {
      if (!rsDrag || ev.pointerId !== rsDrag.id) return;
      var p = projectResize(rsDrag.w0, ev.screenX - rsDrag.sx, ev.screenY - rsDrag.sy, maxW);
      rsDrag.w = p.w;
      rsDrag.h = p.h;
      if (!rsRaf) {
        rsRaf = requestAnimationFrame(function () {
          rsRaf = 0;
          if (rsDrag) scheduleResize({ w: rsDrag.w, h: rsDrag.h });
        });
      }
    });
    rs.addEventListener('pointerup', endResize);
    rs.addEventListener('pointercancel', endResize);
    rs.addEventListener('lostpointercapture', endResize);
  }

  /* 键盘只发意图给主窗：Esc 由主窗 MHESC 栈统一分发，空格走主窗播放命令。 */
  window.addEventListener('keydown', function (ev) {
    var key = ev && ev.key;
    if (key === 'Escape' || key === 'Esc' || (ev && ev.keyCode === 27)) {
      if (ev.preventDefault) ev.preventDefault();
      cmd('esc');
    } else if (key === ' ' || key === 'Spacebar' || (ev && ev.code === 'Space')) {
      if (ev.preventDefault) ev.preventDefault();
      cmd('toggle');
    }
  }, true);
})();
