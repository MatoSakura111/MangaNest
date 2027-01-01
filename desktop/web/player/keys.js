/** 播放器统一命令下发、键鼠快捷键与长按倍速状态机（从 player-dock.js 拆分）。 */
window.MHPD_KEYS = function (C) {
  'use strict';
  var S = C.S, ICON = C.ICON, $ = C.$, VOL_SCALE = C.VOL_SCALE;

  /* -------------------------------------------------- 统一命令下发 + 单击即时响应 */
  var SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  var MENU_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  var lastCmdErrAt = 0;

  /** 播放器命令唯一出口：失败必提示，不再静默吞错；按需立刻同步状态。 */
  function sendCmd(action, arg, opts) {
    var p = (arg === undefined)
      ? C.host('mh_player_cmd', action)
      : C.host('mh_player_cmd', action, arg);
    return p.then(function (r) {
      if (opts && typeof opts.onOk === 'function') opts.onOk(r);
      if (opts && opts.sync && S.open) setTimeout(C.tick, 30);
      return r;
    }, function (e) {
      var now = Date.now();
      if (now - lastCmdErrAt > 1200) {
        lastCmdErrAt = now;
        C.say('播放操作失败：' + ((e && e.message) || e || '未知错误'), 3500);
      }
      if (opts && typeof opts.onErr === 'function') opts.onErr(e);
    });
  }

  function applySpeed(sp) {
    var clamped = Math.max(0.25, Math.min(3, Number(sp) || 1));
    sendCmd('speed', clamped, {
      sync: true,
      onOk: function () {
        if (S.st) S.st.speed = clamped;
        C.osd(ICON.ff, clamped + '×');
      }
    });
  }

  function stepSpeed(dir) {
    var cur = Number(S.st && S.st.speed) || 1;
    var best = 0, bestDiff = 999;
    for (var i = 0; i < SPEED_STEPS.length; i++) {
      var d = Math.abs(SPEED_STEPS[i] - cur);
      if (d < bestDiff) { bestDiff = d; best = i; }
    }
    var next = Math.max(0, Math.min(SPEED_STEPS.length - 1, best + dir));
    applySpeed(SPEED_STEPS[next]);
  }

  var clickT = 0;       // 排队中的单击定时器（等待双击判别窗口）
  var clickAt = 0;      // 本次单击实际发出 toggle 的时间戳（供超慢双击撤销）
  var clickPos = { x: 0, y: 0 };
  var dblHandledAt = 0; // 位移容错双击的去重时间戳

  function clickWindow() {
    var ms = Number(S.st && S.st.dblMs) || 500;
    return Math.max(220, Math.min(300, Math.round(ms * 0.56)));
  }

  function clickCancel() {
    if (clickT) { clearTimeout(clickT); clickT = 0; }
    clickAt = 0;
  }

  function clickDrop() {
    clickCancel();
    dblHandledAt = 0;
  }

  function clickCommit() {
    if (!clickT) return;
    clickT = 0;
    clickAt = Date.now();
    var targetIcon = C.isPaused() ? ICON.pause : ICON.play;
    sendCmd('toggle', undefined, {
      sync: true,
      onOk: function () { C.osd(targetIcon); }
    });
  }

  function clickQueue(x, y) {
    clickCancel();
    clickPos.x = Number(x) || 0;
    clickPos.y = Number(y) || 0;
    clickT = setTimeout(clickCommit, clickWindow());
  }

  /* ------------------------------------------- 键盘状态机
     3s 起步平滑指数曲线快进/快退（按总时长 3% 零斜率封顶）；
     低连按长按 350ms 进 2×/倒放，连按达阈值后长按改为持续加速快进/快退。 */
  var INPUT = window.MHInput ? window.MHInput.create() : null;
  var inputTimer = 0;

  var HOLD_MULTS = [1.5, 2, 3];
  var holdIdx = 1;

  function fmtSeekDelta(sec) {
    var sign = sec >= 0 ? '+' : '-';
    var abs = Math.round(Math.abs(Number(sec) || 0));
    if (abs < 60) return sign + abs + 's';
    var m = Math.floor(abs / 60);
    var s = abs % 60;
    return sign + m + 'm' + (s ? ((s < 10 ? '0' : '') + s + 's') : '');
  }

  function holdOsd(dir, mult) {
    C.osd(dir > 0 ? ICON.ff : ICON.rew,
      (dir > 0 ? '' : '◀◀ ') + mult + '×', false, 12000, 'up');
  }

  function holdSpeed(step) {
    if (!INPUT) return;
    var snap = INPUT.snapshot();
    if (snap.state !== 'hold') return;
    var curRate = Number(S.st && S.st.holdRate) || 0;
    if (curRate > 0) {
      for (var i = 0; i < HOLD_MULTS.length; i++) {
        if (Math.abs(HOLD_MULTS[i] - curRate) < 0.05) { holdIdx = i; break; }
      }
    }
    holdIdx = Math.max(0, Math.min(HOLD_MULTS.length - 1, holdIdx + step));
    var m = HOLD_MULTS[holdIdx];
    sendCmd('hold_speed', m, {
      sync: true,
      onOk: function () { holdOsd(snap.dir, m); }
    });
  }

  /** 0ms 乐观更新进度条与时间显示，消除快进/跳转时等待轮询造成的“慢半拍”。 */
  function optimisticSeek(target) {
    var dur = Number(S.st && S.st.duration) || 0;
    var clamped = Math.max(0, dur > 0 ? Math.min(dur, target) : target);
    S.optPos = clamped;
    S.optUntil = Date.now() + 420;
    if (S.st) S.st.pos = clamped;
    var seek = $('pdSeek');
    if (seek && !S.dragSeek && dur > 0) {
      seek.max = String(dur);
      seek.value = String(clamped);
      C.fill(seek);
    }
    if ($('pdTime') && !S.dragSeek) $('pdTime').textContent = C.fmt(clamped) + ' / ' + C.fmt(dur);
    return clamped;
  }

  function currentSeekBase() {
    if (S.optUntil && Date.now() < S.optUntil && S.optPos >= 0) return S.optPos;
    return Number(S.st && S.st.pos) || 0;
  }

  function fireInput(actions) {
    (actions || []).forEach(function (a) {
      if (a.type === 'seek') {
        var shown = (typeof a.total === 'number') ? a.total : a.delta;
        var fast = !!a.fast || (a.count >= 3);
        var holdMs = a.fast ? 900 : undefined;
        optimisticSeek(currentSeekBase() + a.delta);
        C.osd(a.dir > 0 ? ICON.ff : ICON.rew, fmtSeekDelta(shown), false, holdMs);
        sendCmd('seek_rel', fast ? { delta: a.delta, fast: true } : a.delta, {
          onOk: function (r) {
            if (r && typeof r.pos === 'number' && isFinite(r.pos)) {
              S.optPos = r.pos;
              S.optUntil = Date.now() + 360;
            }
          }
        });
      } else if (a.type === 'fast_seek_end') {
        sendCmd('fast_seek_end', undefined, { sync: true });
      } else if (a.type === 'hold') {
        holdIdx = 1;
        sendCmd('hold', a.dir, {
          sync: true,
          onOk: function () { holdOsd(a.dir, HOLD_MULTS[holdIdx]); }
        });
      } else if (a.type === 'hold_end') {
        holdIdx = 1;
        sendCmd('hold_end', undefined, {
          sync: true,
          onOk: function () { C.osdOff(); }
        });
      }
    });
  }

  function stopHold() {
    if (INPUT) fireInput(INPUT.reset());
  }

  /** 手动跳过片头/片尾（S 键与右键菜单共用同一判据）。 */
  function manualSkip() {
    if (!window.MHPlayerExtras || !S.st) return;
    var hasNextEp = C.queueHas() && S.queue.index < S.queue.items.length - 1;
    var pref = window.MHPlayerExtras.getSeriesPref(C.currentSeriesKey());
    var skipA = window.MHPlayerExtras.manualSkipAction(
      currentSeekBase(), Number(S.st.duration) || 0, S.st.chapters, pref, hasNextEp
    );
    if (skipA) C.runSkipAction(skipA);
  }

  /* 焦点守卫：只有「正在打字/可编辑」的控件、输入法组字、拖拽进度/音量、
     抽屉菜单/右键菜单打开时才放行浏览器自身处理。普通弹窗 / 动画详情页 /
     源搜索页**不再屏蔽**播放器快捷键 —— 用户要求空格等快捷键不管焦点落在
     页面哪里都生效，鼠标点过左侧面板后按空格照样暂停/播放。 */
  function isEditableTarget(el) {
    if (!el) return false;
    var tag = el.tagName || '';
    if (tag === 'INPUT' || tag === 'SL-SWITCH' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
    if (el.isContentEditable) return true;
    /* ARIA 文本控件（自绘输入框）同样不该被播放器快捷键劫持。 */
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  }
  function keysBlocked(e) {
    if (!e) return false;
    if (e.isComposing) return true;
    if (S.dragSeek || S.volDragging) return true;
    if (S.menu) return true;
    if (C.ctxOpen && C.ctxOpen()) return true;
    return false;
  }

  /* R1-1：阅读器打开时（body.reader-open 由 reader/session.js 维护）播放器
     不吞键，放行给阅读器自己的 document 键盘处理。 */
  function isReaderOpen() {
    try {
      var b = document.body;
      if (b && b.classList && b.classList.contains('reader-open')) return true;
      var rs = window.readerState;
      if (rs && rs.open) return true;
    } catch (e) { }
    return false;
  }

  /* UI-03：起播首拍 volume 未定义/NaN 时从 lastVol 起跳，不按 0 算。 */
  function curVolBase() {
    var raw = S.st && S.st.volume;
    return Number.isFinite(Number(raw)) ? Number(raw) : (Number(S.lastVol) || 0);
  }

  function bindKeys() {
    if (INPUT) {
      if (inputTimer) clearInterval(inputTimer);
      inputTimer = setInterval(function () {
        if (S.open && INPUT) fireInput(INPUT.tick(performance.now()));
      }, 30);
    }
    S.keyHandler = function (e) {
      if (!S.open) return;
      if (isReaderOpen()) return;
      if (isEditableTarget(e.target)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      /* 右键菜单打开时方向键 / 左右 / Enter 交给菜单导航；Esc 仍走 MHESC 统一栈。 */
      if (C.ctxOpen && C.ctxOpen() && C.ctxKey && C.ctxKey(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      /* 空格唯一语义 = 切换播放/暂停：抽屉/右键菜单/连播卡打开时也由播放器吃掉，
         不落到焦点按钮上触发 click（否则会误关侧边栏或误点抽屉内按钮）。 */
      if (e.key === ' ' || e.code === 'Space') {
        if (e.isComposing || S.dragSeek || S.volDragging) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) {
          stopHold();
          clickDrop();
          var spIcon = C.isPaused() ? ICON.pause : ICON.play;
          sendCmd('toggle', undefined, { sync: true, onOk: function () { C.osd(spIcon); } });
        }
        return;
      }
      if (keysBlocked(e)) return;
      /* 片尾连播卡：Enter 立即播放（不抢焦点，也不叫出上下栏）。
         焦点在连播卡（.pdnext）按钮上时让按钮自己处理 Enter，不误切下一集。 */
      if (S.nextCard === 'showing' && (e.key === 'Enter' || e.code === 'NumpadEnter')
          && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('.pdnext'))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) C.nextCardPlayNow();
        return;
      }
      /* 长按加速中：↑/↓ 调倍速，不抢音量（松手后 ↑/↓ 才回到音量）。 */
      if (INPUT && (e.key === 'ArrowUp' || e.key === 'ArrowDown')
          && INPUT.snapshot().state === 'hold') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) holdSpeed(e.key === 'ArrowUp' ? 1 : -1);
        return;
      }
      /* 方向键交给状态机（连系统 repeat 一起吞掉：repeat 会让 count 叠错）。 */
      var dir = INPUT ? window.MHInput.dirOf(e.key) : 0;
      if (dir) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) fireInput(INPUT.keydown(e.key, performance.now()));
        return;
      }
      var handled = true;
      var k = e.key;
      if (k === 'k' || k === 'K') {
        if (!e.repeat) {
          stopHold();
          clickDrop();
          var icon = C.isPaused() ? ICON.pause : ICON.play;
          sendCmd('toggle', undefined, { sync: true, onOk: function () { C.osd(icon); } });
        }
      } else if (k === 'j' || k === 'J') {
        optimisticSeek(currentSeekBase() - 10);
        C.osd(ICON.rew, '-10s');
        sendCmd('seek_rel', -10);
      } else if (k === 'l' || k === 'L') {
        optimisticSeek(currentSeekBase() + 10);
        C.osd(ICON.ff, '+10s');
        sendCmd('seek_rel', 10);
      } else if (k === ',' || e.code === 'Comma') {
        stopHold();
        sendCmd('frame_step', -1, { sync: true, onOk: function () { C.osd(ICON.rew, '-1 帧'); } });
      } else if (k === '.' || e.code === 'Period') {
        stopHold();
        sendCmd('frame_step', 1, { sync: true, onOk: function () { C.osd(ICON.ff, '+1 帧'); } });
      } else if (k === '[' || e.code === 'BracketLeft') {
        stepSpeed(-1);
      } else if (k === ']' || e.code === 'BracketRight') {
        stepSpeed(1);
      } else if (k === '\\' || k === 'Backspace') {
        applySpeed(1);
      } else if (k === 'm' || k === 'M') {
        if (!e.repeat) {
          var nextMute = !(S.st && S.st.mute);
          sendCmd('mute', nextMute, {
            sync: true,
            onOk: function () {
              if (S.st) S.st.mute = nextMute;
              if (typeof C.volUI === 'function') C.volUI(nextMute ? 0 : (Number(S.st && S.st.volume) || 0));
              C.osd(nextMute ? ICON.mute : ICON.vol, nextMute ? '静音' : '取消静音');
            }
          });
        }
      } else if (k >= '0' && k <= '9') {
        if (!e.repeat) {
          var dur = Number(S.st && S.st.duration) || 0;
          if (dur > 0) {
            var pct = Number(k) * 10;
            var target = dur * (Number(k) / 10);
            optimisticSeek(target);
            C.osd(ICON.ff, pct + '%');
            sendCmd('seek', target);
          }
        }
      } else if (k === 'ArrowUp') {
        var up = Math.min(100 * VOL_SCALE, curVolBase() + 10);
        C.volUI(up);
        C.pushVol(up);
        C.osd(ICON.vol, Math.round(up / VOL_SCALE) + '%');
      } else if (k === 'ArrowDown') {
        var dn = Math.max(0, curVolBase() - 10);
        C.volUI(dn);
        C.pushVol(dn);
        C.osd(ICON.vol, Math.round(dn / VOL_SCALE) + '%');
      } else if (k === 'f' || k === 'F') {
        if (!e.repeat) {
          C.osd(S.full ? ICON.exit : ICON.full);
          C.setFull(!S.full, true);
        }
      } else if (k === 's' || k === 'S') {
        if (!e.repeat) manualSkip();
      } else if (k === 'd' || k === 'D') {
        if (!e.repeat) C.toggleDanmaku();
      } else if (k === 'PageUp' || e.code === 'PageUp') {
        /* 上一集：复用点击 #pdPrev 的同一条切集闸门 C.stepQueue（首集/无队列由内部边界拦下）。 */
        if (!e.repeat && C.queueHas()) C.stepQueue(-1);
      } else if (k === 'PageDown' || e.code === 'PageDown') {
        /* 下一集：复用点击 #pdNext 的同一条切集闸门 C.stepQueue（末集/无队列由内部边界拦下）。 */
        if (!e.repeat && C.queueHas()) C.stepQueue(1);
      } else {
        handled = false;
      }
      if (handled) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', S.keyHandler, true);
    S.upHandler = function (e) {
      if (!S.open) return;
      if (isReaderOpen()) return;
      /* 空格 keyup 也不许激活当前焦点按钮（浏览器在按钮上 keyup 触发 click）。 */
      if ((e.key === ' ' || e.code === 'Space')
          && !isEditableTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (!INPUT) return;
      if (keysBlocked(e)) { fireInput(INPUT.reset()); return; }
      if (!window.MHInput.dirOf(e.key)) return;
      e.preventDefault();
      fireInput(INPUT.keyup(e.key, performance.now()));
    };
    window.addEventListener('keyup', S.upHandler, true);
    /* 失焦必须收干净：否则 mpv 会一直 2× 或一直倒放。 */
    S.blurHandler = function () { stopHold(); };
    window.addEventListener('blur', S.blurHandler);
  }

  function unbindKeys() {
    stopHold();
    if (typeof C.cancelVol === 'function') C.cancelVol();
    if (S.dragSeek || S.volDragging) {
      S.dragSeek = false;
      S.volDragging = false;
      if (INPUT) fireInput(INPUT.setBlocked(false));
    }
    if (inputTimer) { clearInterval(inputTimer); inputTimer = 0; }
    if (S.keyHandler) window.removeEventListener('keydown', S.keyHandler, true);
    if (S.upHandler) window.removeEventListener('keyup', S.upHandler, true);
    if (S.blurHandler) window.removeEventListener('blur', S.blurHandler);
    S.keyHandler = null;
    S.upHandler = null;
    S.blurHandler = null;
  }

  /** 画面上的鼠标动作（宿主轮询鼠标状态后转发过来）。
   *
   *  单击 = 播放/暂停，双击 = 全屏进/出。
   *  「单击与双击毫无足够的毫秒来区分动作，双击进入全屏往往导致暂停」
   *  —— 所以单击要**等 240ms**：这期间来了第二下就整单取消，只做全屏。
   *  240ms 是"手速上限的一半"：再长会明显觉得暂停迟钝，再短双击就抢不到。 */
  /** 右键菜单（系统原生，id 约定见 player_dock.rs 的 track_menu）。
   *  1 媒体信息 / 2 截图 / 3 定位文件或复制链接 / 11..16 播放速度。 */

  function bindStageClicks(st) {
    st.addEventListener('click', function (e) {
      if (e.button !== 0) return;
      if (S.clickMute && Date.now() - S.clickMute < 600) {
        S.clickMute = 0;
        clickCancel();
        return;
      }
      if (S.ctxMute && Date.now() - S.ctxMute < 400) { clickCancel(); return; }
      if (e.detail >= 2) {
        if (clickT) { clearTimeout(clickT); clickT = 0; }
        return;
      }
      if (clickT && Math.hypot(e.clientX - clickPos.x, e.clientY - clickPos.y) <= 16) {
        clickCancel();
        dblHandledAt = Date.now();
        C.osd(S.full ? ICON.exit : ICON.full);
        C.setFull(!S.full);
        return;
      }
      clickQueue(e.clientX, e.clientY);
    });
    st.addEventListener('dblclick', function () {
      if (S.ctxMute && Date.now() - S.ctxMute < 400) { clickCancel(); return; }
      if (dblHandledAt && Date.now() - dblHandledAt < 300) { dblHandledAt = 0; return; }
      var landed = clickAt;
      var dblMs = Number(S.st && S.st.dblMs) || 500;
      var shouldRevert = !!(landed && (Date.now() - landed <= Math.max(dblMs + 150, 700)));
      clickCancel();
      if (shouldRevert) sendCmd('toggle', undefined, { sync: true });
      C.osd(S.full ? ICON.exit : ICON.full);
      C.setFull(!S.full);
    });
    st.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      C.contextMenu(e.clientX, e.clientY);
    });
  }

  return {
    INPUT: INPUT,
    MENU_SPEEDS: MENU_SPEEDS,
    sendCmd: sendCmd,
    applySpeed: applySpeed,
    stepSpeed: stepSpeed,
    clickCancel: clickCancel,
    clickDrop: clickDrop,
    clickQueue: clickQueue,
    fmtSeekDelta: fmtSeekDelta,
    optimisticSeek: optimisticSeek,
    currentSeekBase: currentSeekBase,
    fireInput: fireInput,
    manualSkip: manualSkip,
    bindKeys: bindKeys,
    unbindKeys: unbindKeys,
    bindStageClicks: bindStageClicks
  };
};
