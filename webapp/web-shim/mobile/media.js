/**
 * MangaNest Web Mobile — Built-in Manga Reader chrome/sheet ergonomics
 * and Built-in Video Player touch gestures (2x hold, horizontal scrub).
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  // ---------------------------------------------------------------- Manga Reader
  function setReaderChrome(layer, on, autoHideMs) {
    var state = M.state;
    if (!layer) return;
    clearTimeout(state.readerChromeTimer);
    state.readerChromeTimer = 0;
    layer.classList.toggle('mh-chrome-on', !!on);
    if (on && autoHideMs > 0) {
      var scheduleReaderChromeHide = function () {
        state.readerChromeTimer = setTimeout(function () {
          state.readerChromeTimer = 0;
          var menu = document.getElementById('readerMenu');
          var vpop = document.getElementById('readerVolPop');
          if ((menu && !menu.hidden) || (vpop && !vpop.hidden)) {
            /* 抽屉开着不能收控制条：重排一次，关闭抽屉后仍会自动隐藏，而不是永久常驻。 */
            scheduleReaderChromeHide();
            return;
          }
          layer.classList.remove('mh-chrome-on');
        }, autoHideMs);
      };
      scheduleReaderChromeHide();
    }
  }

  function decorateReaderSheets() {
    if (!M.isMobileNow()) return;
    var menu = document.getElementById('readerMenu');
    if (menu) {
      M.ensureGrabHandle(menu);
      M.attachSwipeDismiss(menu, {
        isOpen: function () { return !menu.hidden; },
        onDismiss: function () {
          var btn = document.getElementById('readerMenuBtn');
          if (btn) btn.click();
          else menu.hidden = true;
        },
      });
    }
    var vpop = document.getElementById('readerVolPop');
    if (vpop) {
      M.ensureGrabHandle(vpop);
      M.attachSwipeDismiss(vpop, {
        isOpen: function () { return !vpop.hidden; },
        onDismiss: function () {
          var x = vpop.querySelector('.rvp-x');
          if (x) x.click();
          else vpop.hidden = true;
        },
      });
    }
  }

  function bindReaderMobile(layer) {
    var state = M.state;
    if (!layer || layer.__mhMobileBound) return;
    layer.__mhMobileBound = true;

    var tapX = 0;
    var tapY = 0;
    var moved = false;

    layer.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow()) return;
      if (ev.touches && ev.touches.length === 1) {
        tapX = ev.touches[0].clientX;
        tapY = ev.touches[0].clientY;
        moved = false;
      } else {
        moved = true;
        if (state.readerTapTimer) {
          clearTimeout(state.readerTapTimer);
          state.readerTapTimer = 0;
        }
      }
    }, { passive: true });

    layer.addEventListener('touchmove', function (ev) {
      if (!M.isMobileNow() || moved || !ev.touches || !ev.touches[0]) return;
      if (Math.abs(ev.touches[0].clientX - tapX) > 10 || Math.abs(ev.touches[0].clientY - tapY) > 10) {
        moved = true;
        if (state.readerTapTimer) {
          clearTimeout(state.readerTapTimer);
          state.readerTapTimer = 0;
        }
      }
    }, { passive: true });

    layer.addEventListener('click', function (ev) {
      if (!M.isMobileNow() || moved) return;
      if (root.readerGesture && root.readerGesture.suppressUntil && Date.now() < root.readerGesture.suppressUntil) {
        if (state.readerTapTimer) {
          clearTimeout(state.readerTapTimer);
          state.readerTapTimer = 0;
        }
        return;
      }
      if (ev.target && ev.target.closest && ev.target.closest('#readerTop,#readerBottom,#readerMenu,#readerVolPop,.rnav,.rbtn')) {
        clearTimeout(state.readerChromeTimer);
        return;
      }
      var menu = document.getElementById('readerMenu');
      var vpop = document.getElementById('readerVolPop');
      if ((menu && !menu.hidden) || (vpop && !vpop.hidden)) return;

      var rect = layer.getBoundingClientRect();
      var relX = rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5;
      var isVert = layer.classList.contains('rmode-vertical');

      if (state.readerTapTimer) {
        clearTimeout(state.readerTapTimer);
        state.readerTapTimer = 0;
        return;
      }

      if (isVert || (relX >= 0.25 && relX <= 0.75)) {
        // Delay past double-tap zoom window so double-tapping to zoom never flashes chrome.
        state.readerTapTimer = setTimeout(function () {
          state.readerTapTimer = 0;
          if (root.readerGesture && root.readerGesture.suppressUntil && Date.now() < root.readerGesture.suppressUntil) return;
          var nextOn = !layer.classList.contains('mh-chrome-on');
          setReaderChrome(layer, nextOn, nextOn ? 4000 : 0);
        }, 240);
      } else if (layer.classList.contains('mh-chrome-on')) {
        setReaderChrome(layer, false, 0);
      }
    });

    layer.addEventListener('scroll', function (ev) {
      if (!M.isMobileNow() || !ev.target || ev.target.id !== 'readerBody') return;
      var st = ev.target.scrollTop || 0;
      if (Math.abs(st - state.readerLastScrollTop) > 22 && layer.classList.contains('mh-chrome-on')) {
        setReaderChrome(layer, false, 0);
      }
      state.readerLastScrollTop = st;
    }, { passive: true, capture: true });
  }

  function syncReaderState() {
    var state = M.state;
    var layer = document.getElementById('readerLayer');
    var open = !!(layer && layer.style.display && layer.style.display !== 'none');
    document.body.classList.toggle('mh-reader-open', open);
    if (layer) {
      bindReaderMobile(layer);
      decorateReaderSheets();
    }
    if (open && !state.readerWasOpen && M.isMobileNow()) {
      setReaderChrome(layer, true, 2400);
    } else if (!open && state.readerWasOpen && layer) {
      if (state.readerTapTimer) {
        clearTimeout(state.readerTapTimer);
        state.readerTapTimer = 0;
      }
      setReaderChrome(layer, false, 0);
    }
    state.readerWasOpen = open;
  }

  // ---------------------------------------------------------------- Video Player
  function showMobilePdOsd(dock, text, opts) {
    var state = M.state;
    if (!dock) return;
    opts = opts || {};
    var el = dock.querySelector('.mh-pd-osd');
    if (!el) {
      el = document.createElement('div');
      el.className = 'mh-pd-osd';
      dock.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle('top-pill', !!opts.top);
    el.classList.add('on');
    clearTimeout(state.pdOsdTimer);
    if (!opts.sticky) {
      state.pdOsdTimer = setTimeout(function () {
        el.classList.remove('on', 'top-pill');
      }, opts.ms || 700);
    }
  }

  function hideMobilePdOsd(dock) {
    var state = M.state;
    clearTimeout(state.pdOsdTimer);
    state.pdOsdTimer = 0;
    var el = dock && dock.querySelector('.mh-pd-osd');
    if (el) el.classList.remove('on', 'top-pill');
  }

  /* 锁屏按钮图标：开锁（未锁）与闭锁（已锁）切换，均为 currentColor 描边 SVG */
  var MH_LOCK_SVG_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 7.6-1.7"/></svg>';
  var MH_LOCK_SVG_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

  function setMobileScreenLocked(dock, on) {
    if (!dock || !dock.classList) return;
    dock.classList.toggle('mh-slocked', !!on);
    var btn = dock.querySelector ? dock.querySelector('#mhScreenLock') : null;
    if (!btn) return;
    btn.classList.toggle('on', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '解锁屏幕' : '锁定屏幕');
    if (btn.__mhLocked !== !!on) {
      btn.__mhLocked = !!on;
      btn.innerHTML = on ? MH_LOCK_SVG_ON : MH_LOCK_SVG_OFF;
    }
  }

  /* 幂等：同一 #pdock 重复绑定只保留一个锁屏按钮 */
  function ensureMobileScreenLock(dock) {
    if (!dock || typeof document === 'undefined') return null;
    var existing = dock.querySelector ? dock.querySelector('#mhScreenLock') : null;
    if (existing) return existing;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'mhScreenLock';
    btn.className = 'mh-slock';
    btn.setAttribute('aria-label', '锁定屏幕');
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = MH_LOCK_SVG_OFF;
    btn.__mhLocked = false;
    dock.appendChild(btn);
    return btn;
  }

  /* 控制栏显隐唯一真源是桌面 player/stage.js 的 S.bars（BARS_MS=1700）：
     亮栏走 MHPLAYER.showBars()、收栏走 MHPLAYER.hideBars()，由桌面 paintBars() 同步 .bars-off。 */
  function findMobilePdDock(dock) {
    if (dock) return dock;
    return (typeof document !== 'undefined' && document.querySelector)
      ? document.querySelector('.pdock')
      : null;
  }

  function showMobilePlayerBars(dock) {
    var pl = root.MHPLAYER;
    if (pl && typeof pl.showBars === 'function') {
      try { pl.showBars(); } catch (e) { }
    }
  }

  function hideMobilePlayerBars(dock) {
    var pl = root.MHPLAYER;
    if (pl && typeof pl.hideBars === 'function') {
      try { pl.hideBars(); } catch (e) { }
    }
  }

  function mobilePlayerBarsVisible(dock) {
    var d = findMobilePdDock(dock);
    if (d && d.classList && d.classList.contains('bars-off')) return false;
    if (typeof document !== 'undefined' && document.body && document.body.classList
      && document.body.classList.contains('pd-bars-off')) return false;
    return true;
  }

  /* 手机端屏蔽桌面 .pd-peek 左边缘抽拉抽屉：幂等包装 MHPEEK.attach，
     手机上一律不挂握把/拖拽监听（脚本顺序不定，所以每次清理都再确认一次）。 */
  function wrapMobilePeek() {
    var peek = root.MHPEEK;
    if (!peek || typeof peek.attach !== 'function') return false;
    if (peek.attach.__mhMobileWrapper) {
      peek.__mhMobileWrapped = true;
      return false;
    }
    var orig = peek.attach;
    peek.__mhOrigAttach = orig;
    var wrapped = function () {
      if (M.isMobileNow()) return null;
      return orig.apply(this, arguments);
    };
    wrapped.__mhMobileWrapper = true;
    peek.attach = wrapped;
    peek.__mhMobileWrapped = true;
    return true;
  }

  function sanitizeModalBox(box) {
    var changed = 0;
    if (!box || !box.style) return 0;
    var tf = box.style.transform || '';
    if (tf && /translate3d/i.test(tf)) {
      box.style.removeProperty('transform');
      changed++;
    }
    if (box.style.paddingLeft) {
      box.style.removeProperty('padding-left');
      changed++;
    }
    var kids = box.children;
    if (kids && kids.length) {
      for (var i = 0; i < kids.length; i++) {
        var k = kids[i];
        if (k && k.style && k.style.opacity) {
          k.style.removeProperty('opacity');
          changed++;
        }
      }
    }
    return changed;
  }

  function sanitizeMobilePlayerHost() {
    var changed = 0;
    wrapMobilePeek();
    if (!M.isMobileNow() || typeof document === 'undefined') return changed;
    var lockList = document.querySelectorAll ? document.querySelectorAll('#mhScreenLock') : null;
    if (lockList && lockList.length > 1) {
      for (var li = lockList.length - 1; li > 0; li--) {
        if (lockList[li].parentNode) {
          lockList[li].parentNode.removeChild(lockList[li]);
          changed++;
        }
      }
    }
    var hosts = document.querySelectorAll ? document.querySelectorAll('.modal.pd-split') : null;
    if (!hosts || !hosts.length) return changed;
    for (var i = 0; i < hosts.length; i++) {
      var host = hosts[i];
      if (host.classList && host.classList.contains('pd-peek')) {
        host.classList.remove('pd-peek');
        changed++;
      }
      if (host.style && host.style.paddingLeft) {
        host.style.removeProperty('padding-left');
        changed++;
      }
      var kids = host.children;
      if (!kids) continue;
      for (var j = 0; j < kids.length; j++) {
        var el = kids[j];
        if (el && el.classList && el.classList.contains('modalbox')) {
          changed += sanitizeModalBox(el);
        }
      }
    }
    return changed;
  }

  function observerRecordsRelevant(records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type === 'attributes') {
        var t = r.target;
        if (t && t.classList && (t.classList.contains('modal') || t.classList.contains('pd-split') || t.classList.contains('pdock'))) return true;
        continue;
      }
      var nodes = r.addedNodes || [];
      for (var j = 0; j < nodes.length; j++) {
        var n = nodes[j];
        if (!n || n.nodeType !== 1) continue;
        if (n.id === 'pdock') return true;
        if (n.classList && (n.classList.contains('modal') || n.classList.contains('pdock') || n.classList.contains('pd-split'))) return true;
      }
    }
    return false;
  }

  /* 监听 body：桌面 player-dock / anime-detail 往宿主上补 .pd-split / .pd-peek，
     这里节流清掉（改前先判断、改完丢弃自身记录，避免自触发死循环）。 */
  function bindMobileHostObserver() {
    var state = M.state;
    if (state.pdHostObs || typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
    var pending = false;
    var obs = new MutationObserver(function (records) {
      if (state.pdSanitizeBusy || state.syncBusy) return;
      if (!observerRecordsRelevant(records)) return;
      if (pending) return;
      pending = true;
      var run = function () {
        pending = false;
        if (state.syncBusy) return;
        state.pdSanitizeBusy = true;
        try {
          sanitizeMobilePlayerHost();
        } finally {
          state.pdSanitizeBusy = false;
        }
        try { obs.takeRecords(); } catch (e) { }
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    });
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    state.pdHostObs = obs;
  }

  function ensureStageTouchClickGuard() {
    if (typeof document === 'undefined') return null;
    if (document.__mhStageTouchClickGuard) return document.__mhStageTouchClickGuard;
    var g = { lastTouchAt: 0 };
    document.__mhStageTouchClickGuard = g;
    /* document 捕获阶段先于 #pdStage 目标监听（keys.js bindStageClicks）执行，
       触摸落在舞台画面后 1s 内的合成 click 一律拦死，避免桌面单击暂停/双击全屏。 */
    document.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (t && t.closest && t.closest('.pdock.mh-slocked') && !t.closest('#mhScreenLock')) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (!g.lastTouchAt || Date.now() - g.lastTouchAt >= 1000) return;
      if (!t || !t.closest || !t.closest('#pdStage')) return;
      if (t.closest('.pdtop, .pdbottom, .pdmenu, .pdchip, .pdbtn, .pdprog, .pdseek, .pdskip, .pdnext, .pdmenu-resize, .mh-slock')) return;
      ev.preventDefault();
      ev.stopPropagation();
    }, true);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden !== true) return;
      var s = M.state;
      if (s.pdTapTimer) { clearTimeout(s.pdTapTimer); s.pdTapTimer = 0; }
      s.pdLastTap = 0;
    });
    return g;
  }

  function bindPlayerDockMobile(dock) {
    var state = M.state;
    if (!dock || dock.__mhMobileBound) return;
    dock.__mhMobileBound = true;
    sanitizeMobilePlayerHost();
    bindMobileHostObserver();
    var stage = dock.querySelector('#pdStage');
    if (!stage) return;

    if (M.isMobileNow()) {
      showMobilePlayerBars(dock);
      ensureMobileScreenLock(dock);
      setMobileScreenLocked(dock, false);
    }

    var guard = ensureStageTouchClickGuard();
    var EDGE_GUARD = 24;
    var CTRL_SEL = '.pdtop, .pdbottom, .pdmenu, .pdchip, .pdbtn, .pdprog, .pdseek, .pdskip, .pdnext, .pdmenu-resize';

    function touchOnControls(ev) {
      var t = ev.target;
      return !!(t && t.closest && t.closest(CTRL_SEL));
    }

    function noteStageTouch() {
      if (guard) guard.lastTouchAt = Date.now();
    }

    dock.addEventListener('pointerdown', function (ev) {
      if (!M.isMobileNow()) return;
      if (dock.classList.contains('mh-slocked')) return;
      if (ev.target && ev.target.closest && ev.target.closest('.pdtop, .pdbottom, .pdmenu')) {
        showMobilePlayerBars(dock);
      }
    }, { passive: true });

    var gMode = '';
    var gStartX = 0;
    var gStartY = 0;
    var gStartT = 0;
    var gBasePos = 0;
    var gDur = 0;
    var gTargetPos = 0;
    var gHoldTimer = 0;

    function clearHoldTimer() {
      if (gHoldTimer) { clearTimeout(gHoldTimer); gHoldTimer = 0; }
    }

    function cancelTapTimer() {
      if (state.pdTapTimer) { clearTimeout(state.pdTapTimer); state.pdTapTimer = 0; }
    }

    /* 切后台/失焦时浏览器常不派发 touchend/touchcancel：在此中止舞台手势，避免 2 倍速与单击定时器残留。 */
    function abortStageGesture() {
      clearHoldTimer();
      var ps = MHWEB.playerSurface;
      if (gMode === 'hold2x' && ps && typeof ps.cmd === 'function') {
        try { ps.cmd('hold_end'); } catch (e) { }
      }
      if (gMode) hideMobilePdOsd(dock);
      gMode = '';
      cancelTapTimer();
      state.pdLastTap = 0;
    }

    if (!dock.__mhAbortBound) {
      dock.__mhAbortBound = true;
      document.addEventListener('visibilitychange', function () {
        if (document.hidden === true) abortStageGesture();
      });
      window.addEventListener('pagehide', abortStageGesture);
      window.addEventListener('blur', abortStageGesture);
    }

    function toggleMobileBars() {
      if (dock.classList.contains('mh-slocked')) return;
      if (mobilePlayerBarsVisible(dock)) hideMobilePlayerBars(dock);
      else showMobilePlayerBars(dock);
    }

    if (M.isMobileNow()) {
      var lockBtn = ensureMobileScreenLock(dock);
      if (lockBtn) {
        lockBtn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var nextOn = !dock.classList.contains('mh-slocked');
          clearHoldTimer();
          if (gMode === 'hold2x') {
            var lps = MHWEB.playerSurface;
            if (lps && typeof lps.cmd === 'function') lps.cmd('hold_end');
          }
          gMode = '';
          cancelTapTimer();
          state.pdLastTap = 0;
          state.pdSuppressClickUntil = Date.now() + 400;
          hideMobilePdOsd(dock);
          setMobileScreenLocked(dock, nextOn);
          if (nextOn) hideMobilePlayerBars(dock);
          else showMobilePlayerBars(dock);
        });
      }
    }

    stage.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow() || !ev.touches || ev.touches.length !== 1) return;
      if (dock.classList.contains('mh-slocked')) {
        cancelTapTimer();
        state.pdLastTap = 0;
        return;
      }
      if (dock.classList.contains('menu-on')) return;
      if (touchOnControls(ev)) return;
      noteStageTouch();
      gMode = '';
      gStartX = ev.touches[0].clientX;
      gStartY = ev.touches[0].clientY;
      gStartT = Date.now();
      var ps = MHWEB.playerSurface;
      var st = ps && ps.state;
      gBasePos = (st && isFinite(st.pos)) ? st.pos : 0;
      gDur = (st && isFinite(st.duration) && st.duration > 0) ? st.duration : 0;
      gTargetPos = gBasePos;

      clearHoldTimer();
      if (st && !st.paused && st.alive) {
        gHoldTimer = setTimeout(function () {
          gHoldTimer = 0;
          if (!M.isMobileNow() || gMode || dock.classList.contains('mh-slocked')) return;
          gMode = 'hold2x';
          cancelTapTimer();
          state.pdLastTap = 0;
          state.pdSuppressClickUntil = Date.now() + 600;
          M.vibrateLight();
          if (ps && typeof ps.cmd === 'function') ps.cmd('hold_speed', 2);
          showMobilePdOsd(dock, '2.0× 倍速播放', { sticky: true, top: true });
        }, 420);
      }
    }, { passive: true });

    stage.addEventListener('touchmove', function (ev) {
      if (!M.isMobileNow() || !ev.touches || !ev.touches[0]) return;
      if (dock.classList.contains('mh-slocked')) return;
      var dx = ev.touches[0].clientX - gStartX;
      var dy = ev.touches[0].clientY - gStartY;
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) clearHoldTimer();
      if (gMode === 'hold2x') return;

      var viewW = root.innerWidth || 0;
      var edgeOk = gStartX >= EDGE_GUARD && gStartX <= viewW - EDGE_GUARD;
      if (!gMode && edgeOk && Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.35 && gDur > 0) {
        gMode = 'scrub';
        cancelTapTimer();
        state.pdLastTap = 0;
      }
      if (gMode === 'scrub') {
        ev.preventDefault();
        var rect = stage.getBoundingClientRect();
        var spanSec = Math.min(180, Math.max(60, gDur * 0.28));
        var deltaSec = (dx / Math.max(200, rect.width || 360)) * spanSec;
        gTargetPos = Math.max(0, Math.min(gDur, gBasePos + deltaSec));
        var diff = Math.round(gTargetPos - gBasePos);
        var sign = diff >= 0 ? '+' : '';
        showMobilePdOsd(dock, M.fmtTime(gTargetPos) + ' / ' + M.fmtTime(gDur) + '  (' + sign + diff + 's)', { sticky: true });
      }
    }, { passive: false });

    function endGestureMode(suppressMs) {
      clearHoldTimer();
      var ps = MHWEB.playerSurface;
      if (gMode === 'hold2x') {
        gMode = '';
        if (ps && typeof ps.cmd === 'function') ps.cmd('hold_end');
        hideMobilePdOsd(dock);
      } else if (gMode === 'scrub') {
        gMode = '';
        if (ps && typeof ps.cmd === 'function') ps.cmd('seek', gTargetPos);
        hideMobilePdOsd(dock);
      } else {
        gMode = '';
        return false;
      }
      state.pdSuppressClickUntil = Date.now() + suppressMs;
      state.pdLastTap = 0;
      return true;
    }

    stage.addEventListener('touchend', function (ev) {
      if (dock.classList.contains('mh-slocked')) {
        clearHoldTimer();
        gMode = '';
        cancelTapTimer();
        state.pdLastTap = 0;
        return;
      }
      /* 触点起于控制条：touchstart 已早退，这里必须同样早退，否则会拿上一次舞台手势的残留起点误判单击/双击。 */
      if (touchOnControls(ev)) {
        clearHoldTimer();
        if (gMode === 'hold2x') {
          var psCtl = MHWEB.playerSurface;
          if (psCtl && typeof psCtl.cmd === 'function') {
            try { psCtl.cmd('hold_end'); } catch (e) { }
          }
          hideMobilePdOsd(dock);
        }
        gMode = '';
        cancelTapTimer();
        state.pdLastTap = 0;
        return;
      }
      noteStageTouch();
      if (!M.isMobileNow()) {
        clearHoldTimer();
        gMode = '';
        cancelTapTimer();
        state.pdLastTap = 0;
        return;
      }
      if (endGestureMode(600)) return;
      var t = ev.changedTouches && ev.changedTouches[0];
      var endX = t ? t.clientX : gStartX;
      var endY = t ? t.clientY : gStartY;
      var now = Date.now();
      var moved = Math.hypot(endX - gStartX, endY - gStartY);
      var heldMs = now - gStartT;
      if (moved < 12 && heldMs < 400) {
        var lastAt = state.pdLastTap || 0;
        var lastDist = Math.hypot(endX - (state.pdLastX || 0), endY - (state.pdLastY || 0));
        if (lastAt && now - lastAt < 280 && lastDist < 30) {
          cancelTapTimer();
          state.pdLastTap = 0;
          var ps = MHWEB.playerSurface;
          var st = ps && ps.state;
          var wasPaused = !st || !!st.paused;
          if (ps && typeof ps.cmd === 'function') ps.cmd('toggle');
          showMobilePdOsd(dock, wasPaused ? '继续播放' : '暂停', { ms: 650 });
          state.pdSuppressClickUntil = now + 600;
          return;
        }
        state.pdLastTap = now;
        state.pdLastX = endX;
        state.pdLastY = endY;
        cancelTapTimer();
        state.pdTapTimer = setTimeout(function () {
          state.pdTapTimer = 0;
          if (!M.isMobileNow()) return;
          toggleMobileBars();
        }, 280);
        return;
      }
      cancelTapTimer();
      state.pdLastTap = 0;
      state.pdSuppressClickUntil = now + 600;
    }, { passive: true });

    stage.addEventListener('touchcancel', function () {
      clearHoldTimer();
      noteStageTouch();
      var ps = MHWEB.playerSurface;
      if (gMode === 'hold2x' && ps && typeof ps.cmd === 'function') ps.cmd('hold_end');
      if (gMode) hideMobilePdOsd(dock);
      gMode = '';
      cancelTapTimer();
      state.pdLastTap = 0;
      state.pdSuppressClickUntil = Date.now() + 600;
    }, { passive: true });
  }

  M.syncReaderState = syncReaderState;
  M.bindPlayerDockMobile = bindPlayerDockMobile;
  M.sanitizeMobilePlayerHost = sanitizeMobilePlayerHost;
})(typeof globalThis !== 'undefined' ? globalThis : window);
