/* 独立小窗页控制器：仅由 mini.html 加载（body.miniwin）；主页面不再加载本脚本。
   只渲染控件、转发宿主命令，不承载播放器 DOM；顶层 projectResize 导出供单测直接加载。 */
(function () {
  'use strict';
  /* 小窗尺寸常量（CSS px，逻辑尺度）：
     - 初始 / 默认 320×180：用户认可的初始尺寸，创建时保持不变（只要没超动态上限）；
     - 16:9 锁比：RATIO = 高/宽 = 9/16；
     - 最小宽 MINI_MIN_W 的数值依据：左上拖动把手 .pdmini-grip 占 left 8 + width 44 = 52px；
       右上四按钮 .pdmini-ctl 为 4×26px + 3×4px gap = 116px，再 + 右内距 8px；
       两者需要安全间距，故最小宽 ≥ 52 + 116 + 8 + 间距，取干净保守值 280px
       （对应最小高 round(280×9/16)=158，保证顶栏把手与按钮永不重叠、底栏不挤）。 */
  var MINI_W = 320, MINI_H = 180, MINI_MIN_W = 280;
  var RATIO = MINI_H / MINI_W; /* 高 / 宽 = 9/16 */

  /* 纯函数：给定主窗可视尺寸(CSS px)与锁定宽高比 a(=h/w)，返回小窗尺寸上下限。
     上限策略「最大缩放到软件窗口大小的四分之一」：
       面积上限 = 主窗可视面积 × 0.25，即 width×height ≤ appW×appH/4；
       锁定 h = w×a 代入 → w×w×a ≤ appW×appH/4 → w ≤ sqrt(appW×appH / (4a))；
       再受主窗物理宽/高约束：w ≤ appW 且 w×a ≤ appH → w ≤ appH/a，三者取最小。
     拿不到主窗尺寸时上限取 4096（即不设实际约束）。 */
  function maxBounds(appW, appH, aspect) {
    var a = (typeof aspect === 'number' && isFinite(aspect) && aspect > 0) ? aspect : RATIO;
    var minW = MINI_MIN_W;
    var W = Number(appW), H = Number(appH), maxW;
    if (isFinite(W) && W > 0 && isFinite(H) && H > 0) {
      var areaCap = Math.sqrt((W * H) / (4 * a));
      maxW = Math.floor(Math.min(areaCap, W, H / a));
      /* 极小主窗退化时至少保住最小宽（不重叠优先于四分之一面积）。 */
      if (maxW < minW) maxW = minW;
    } else {
      maxW = 4096;
    }
    return { maxW: maxW, maxH: Math.round(maxW * a), minW: minW, minH: Math.round(minW * a) };
  }

  /* 纯函数（单一真源）：把目标宽 w 按实时 min/max 夹取，并按锁定比例算高。
     初始、按钮/手柄缩放、拖拽缩放、主窗 resize 重算全部走这里。 */
  function clampMiniSize(w, h, appW, appH, aspect) {
    var a = (typeof aspect === 'number' && isFinite(aspect) && aspect > 0) ? aspect : RATIO;
    var b = maxBounds(appW, appH, a);
    var cw = Number(w);
    if (!isFinite(cw) || cw <= 0) cw = MINI_W;
    cw = Math.max(b.minW, Math.min(b.maxW, Math.round(cw)));
    return { w: cw, h: Math.round(cw * a), maxW: b.maxW, maxH: b.maxH, minW: b.minW, minH: b.minH };
  }

  /* 只有宿主给出上限（老契约）时把宽夹到 [MINI_MIN_W, maxW]。 */
  function boundW(w, maxW) {
    var cap = Number(maxW);
    if (!isFinite(cap) || cap < MINI_MIN_W) cap = 4096;
    return Math.max(MINI_MIN_W, Math.min(cap, Math.round(w)));
  }

  /* 纯函数：沿 16:9 对角线最小二乘投影位移后夹取。
     给了主窗尺寸(appW/appH)就走单一真源 clampMiniSize 实时算上限（拖拽/窗口 resize 同源）；
     否则退回宿主给的 maxW（老契约）。左上锚点由宿主保持。 */
  function projectResize(startW, dx, dy, maxW, appW, appH) {
    var dw = (dx + RATIO * dy) / (1 + RATIO * RATIO);
    var w0 = (startW || MINI_W) + dw;
    if (isFinite(Number(appW)) && Number(appW) > 0 && isFinite(Number(appH)) && Number(appH) > 0) {
      var c = clampMiniSize(w0, null, Number(appW), Number(appH), RATIO);
      return { w: c.w, h: c.h };
    }
    var w = boundW(w0, maxW);
    return { w: w, h: Math.round(w * RATIO) };
  }
  window.MHMINI_PAGE = { projectResize: projectResize, clampMiniSize: clampMiniSize, maxBounds: maxBounds };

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
    /* maxW 为宿主回调的实时上限；appW/appH 为主窗可视尺寸（宿主回传，供 clampMiniSize 同源换算）。 */
    var rsSeq = 0, rsInFlight = false, rsPending = null, rsLastSent = null, maxW = 0, appW = 0, appH = 0;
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
        if (r && typeof r.appW === 'number' && isFinite(r.appW) && r.appW > 0) appW = r.appW;
        if (r && typeof r.appH === 'number' && isFinite(r.appH) && r.appH > 0) appH = r.appH;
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
      var h0 = projectResize(w0, 0, 0, maxW, appW, appH).h;
      rsDrag = { id: ev.pointerId, sx: ev.screenX, sy: ev.screenY, w0: w0, w: w0, h: h0 };
      rsLastSent = null;
      try { rs.setPointerCapture(ev.pointerId); } catch (e) { }
    });
    rs.addEventListener('pointermove', function (ev) {
      if (!rsDrag || ev.pointerId !== rsDrag.id) return;
      var p = projectResize(rsDrag.w0, ev.screenX - rsDrag.sx, ev.screenY - rsDrag.sy, maxW, appW, appH);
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

  /* 键盘：非编辑类按键原样转回主窗，由主窗同一份 keyHandler 处理（与主窗快捷键
     同一套映射，小窗不再维护第二份键表）；Esc 仍走主窗 MHESC 栈。
     监听只绑一次，重复加载脚本不会重复触发。 */
  function isEditableTarget(el) {
    if (!el) return false;
    var tag = el.tagName || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  }
  function onKeyDown(ev) {
    if (!ev) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (isEditableTarget(ev.target)) return;
    var key = ev.key;
    if (key === 'Escape' || key === 'Esc' || ev.keyCode === 27) {
      if (ev.preventDefault) ev.preventDefault();
      cmd('esc');
      return;
    }
    /* 空格与方向键在本页有默认行为（页面滚动 / 聚焦按钮触发点击），必须吞掉；
       其余键没有默认动作，转发即可（Enter 仍留给聚焦按钮自己点击）。 */
    if ((key === ' ' || key === 'Spacebar' || ev.code === 'Space'
        || key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight')
        && ev.preventDefault) {
      ev.preventDefault();
    }
    if (ev.stopPropagation) ev.stopPropagation();
    call('mh_player_mini_key', {
      type: 'keydown',
      key: key || '',
      code: ev.code || '',
      repeat: !!ev.repeat,
      isComposing: !!ev.isComposing
    });
  }
  /* 方向键单击要等 keyup 才结算、长按/持续快进要 keyup 收尾，必须一起转发。 */
  function onKeyUp(ev) {
    if (!ev) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (isEditableTarget(ev.target)) return;
    if (ev.stopPropagation) ev.stopPropagation();
    call('mh_player_mini_key', {
      type: 'keyup',
      key: ev.key || '',
      code: ev.code || '',
      repeat: !!ev.repeat,
      isComposing: !!ev.isComposing
    });
  }
  if (!window.__mhMiniKeysBound) {
    window.__mhMiniKeysBound = true;
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    /* 小窗失焦（被主窗/别的窗口切走）：收干净方向键按住态，防 mpv 一直快进。 */
    window.addEventListener('blur', function () {
      call('mh_player_mini_key', { type: 'blur' });
    }, true);
  }
})();
