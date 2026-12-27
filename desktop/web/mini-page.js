/* 独立小窗页（mini.html）控制器：只画控件、转发宿主命令，不承载播放器 DOM。
   index.html 也登记本文件一次：主页面没有 body.miniwin，开头守卫直接 no-op。 */
(function () {
  'use strict';
  if (!document.body || !document.body.classList.contains('miniwin')) return;

  var ICON = {
    play: '<svg viewBox="0 0 16 16"><path d="M4.6 3.1 12.4 8l-7.8 4.9Z" fill="currentColor" stroke="none"/></svg>',
    pause: '<svg viewBox="0 0 16 16"><path d="M5.1 3.2v9.6M10.9 3.2v9.6" stroke-width="2"/></svg>'
  };
  var MINI_W = 320, MINI_H = 180, MINI_MIN_W = 160, MINI_MIN_H = 90;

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
  if (autoBtn) autoBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); toggleAuto(); };
  if (restoreBtn) restoreBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('restore'); };
  if (closeBtn) closeBtn.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); cmd('close'); };

  /* -------------------------------------------------------- 切标签小窗开关 */
  var autoOn = true;
  function paintAuto() {
    if (!autoBtn) return;
    autoBtn.classList.toggle('on', !!autoOn);
    autoBtn.title = autoOn ? '切标签使用小窗：开' : '切标签使用小窗：关';
    autoBtn.setAttribute('aria-label', autoBtn.title);
  }
  function toggleAuto() {
    autoOn = !autoOn;
    paintAuto();
    cmd('toggleAuto');
  }
  function getConfig() {
    return new Promise(function (resolve) {
      if (typeof XMLHttpRequest !== 'function') { resolve({}); return; }
      try {
        var x = new XMLHttpRequest();
        x.open('GET', '/api/config', true);
        x.onreadystatechange = function () {
          if (x.readyState !== 4) return;
          var body = {};
          try { body = JSON.parse(x.responseText) || {}; } catch (e) { body = {}; }
          resolve((body && body.config) || {});
        };
        x.onerror = function () { resolve({}); };
        x.send();
      } catch (e) { resolve({}); }
    });
  }
  getConfig().then(function (c) {
    autoOn = c.pdMini !== false;
    paintAuto();
  });
  paintAuto();

  /* ------------------------------------------------------ 播放/暂停图标同步 */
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

  /* --------------------------------------------------- 右下角拖边缩放（16:9） */
  var rs = $('pdMiniRs');
  if (rs) {
    var rsDrag = null, rsRaf = 0;
    function maxWidth() {
      var sw = (window.screen && window.screen.availWidth) || window.innerWidth || 1280;
      var sh = (window.screen && window.screen.availHeight) || window.innerHeight || 720;
      var k = MINI_W / MINI_H;
      var byW = sw / 5;
      var byH = (sh / 5) * k;
      return Math.max(MINI_MIN_W, Math.min(byW, byH));
    }
    function resizeFrame() {
      rsRaf = 0;
      if (!rsDrag) return;
      call('mh_player_mini_resize', { w: rsDrag.w, h: rsDrag.h });
    }
    function endResize(ev) {
      if (!rsDrag || (ev && ev.pointerId !== undefined && ev.pointerId !== rsDrag.id)) return;
      var d = rsDrag;
      rsDrag = null;
      if (rsRaf) { cancelAnimationFrame(rsRaf); rsRaf = 0; }
      call('mh_player_mini_resize', { w: d.w, h: d.h });
    }
    rs.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      if (ev.stopPropagation) ev.stopPropagation();
      var w0 = window.innerWidth || MINI_W;
      rsDrag = {
        id: ev.pointerId, sx: ev.clientX, sy: ev.clientY,
        w0: w0, w: w0, h: Math.max(MINI_MIN_H, Math.round(w0 * MINI_H / MINI_W))
      };
      try { rs.setPointerCapture(ev.pointerId); } catch (e) { }
    });
    rs.addEventListener('pointermove', function (ev) {
      if (!rsDrag || ev.pointerId !== rsDrag.id) return;
      var k = MINI_W / MINI_H;
      var dx = ev.clientX - rsDrag.sx, dy = ev.clientY - rsDrag.sy;
      /* 沿 16:9 对角线投影位移，横/竖拖都按比例缩放；基于按下时的尺寸算，不累加。 */
      var nw = Math.max(MINI_MIN_W, Math.min(maxWidth(), rsDrag.w0 + (dx + dy * k) / 2));
      rsDrag.w = Math.round(nw);
      rsDrag.h = Math.max(MINI_MIN_H, Math.round(rsDrag.w / k));
      if (!rsRaf) rsRaf = requestAnimationFrame(resizeFrame);
    });
    rs.addEventListener('pointerup', endResize);
    rs.addEventListener('pointercancel', endResize);
  }

  /* -------------------------------------------------------------- 键盘兜底 */
  window.onkeydown = function (ev) {
    var key = ev && ev.key;
    if (key === 'Escape') {
      if (ev.preventDefault) ev.preventDefault();
      cmd('esc');
    } else if (key === ' ' || key === 'Spacebar' || (ev && ev.code === 'Space')) {
      if (ev.preventDefault) ev.preventDefault();
      cmd('toggle');
    }
  };
})();
