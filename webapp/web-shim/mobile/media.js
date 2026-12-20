/**
 * MangaNest Web Mobile — Built-in Manga Reader chrome/sheet ergonomics
 * and Built-in Video Player touch gestures (2x hold, horizontal scrub, double-tap seek/toggle).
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
      state.readerChromeTimer = setTimeout(function () {
        state.readerChromeTimer = 0;
        var menu = document.getElementById('readerMenu');
        var vpop = document.getElementById('readerVolPop');
        if ((menu && !menu.hidden) || (vpop && !vpop.hidden)) return;
        layer.classList.remove('mh-chrome-on');
      }, autoHideMs);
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

  function setPdBars(dock, on) {
    var state = M.state;
    if (!dock) return;
    clearTimeout(state.pdBarTimer);
    state.pdBarTimer = 0;
    dock.classList.toggle('mh-pd-bars', !!on);
    if (on) {
      state.pdBarTimer = setTimeout(function () {
        state.pdBarTimer = 0;
        if (!dock.isConnected || dock.classList.contains('menu-on')) return;
        var st = MHWEB.playerSurface && MHWEB.playerSurface.state;
        if (st && st.paused) return;
        dock.classList.remove('mh-pd-bars');
      }, 3600);
    }
  }

  function bindPlayerDockMobile(dock) {
    var state = M.state;
    if (!dock || dock.__mhMobileBound) return;
    dock.__mhMobileBound = true;
    var stage = dock.querySelector('#pdStage');
    if (!stage) return;

    if (M.isMobileNow()) setPdBars(dock, true);

    dock.addEventListener('pointerdown', function (ev) {
      if (!M.isMobileNow()) return;
      if (ev.target && ev.target.closest && ev.target.closest('.pdtop, .pdbottom, .pdmenu')) {
        setPdBars(dock, true);
      }
    }, { passive: true });

    var gMode = '';
    var gStartX = 0;
    var gStartY = 0;
    var gBasePos = 0;
    var gDur = 0;
    var gTargetPos = 0;
    var gHoldTimer = 0;

    function clearHoldTimer() {
      if (gHoldTimer) { clearTimeout(gHoldTimer); gHoldTimer = 0; }
    }

    stage.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow() || !ev.touches || ev.touches.length !== 1) return;
      if (dock.classList.contains('menu-on')) return;
      gMode = '';
      gStartX = ev.touches[0].clientX;
      gStartY = ev.touches[0].clientY;
      var ps = MHWEB.playerSurface;
      var st = ps && ps.state;
      gBasePos = (st && isFinite(st.pos)) ? st.pos : 0;
      gDur = (st && isFinite(st.duration) && st.duration > 0) ? st.duration : 0;
      gTargetPos = gBasePos;

      clearHoldTimer();
      if (st && !st.paused && st.alive) {
        gHoldTimer = setTimeout(function () {
          gHoldTimer = 0;
          if (!M.isMobileNow() || gMode) return;
          gMode = 'hold2x';
          state.pdSuppressClickUntil = Date.now() + 500;
          M.vibrateLight();
          if (ps && typeof ps.cmd === 'function') ps.cmd('hold_speed', 2);
          showMobilePdOsd(dock, '2.0× 倍速播放', { sticky: true, top: true });
        }, 420);
      }
    }, { passive: true });

    stage.addEventListener('touchmove', function (ev) {
      if (!M.isMobileNow() || !ev.touches || !ev.touches[0]) return;
      var dx = ev.touches[0].clientX - gStartX;
      var dy = ev.touches[0].clientY - gStartY;
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) clearHoldTimer();
      if (gMode === 'hold2x') return;

      if (!gMode && Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.35 && gDur > 0) {
        gMode = 'scrub';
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

    function finishStageTouch() {
      clearHoldTimer();
      var ps = MHWEB.playerSurface;
      if (gMode === 'hold2x') {
        gMode = '';
        state.pdSuppressClickUntil = Date.now() + 450;
        if (ps && typeof ps.cmd === 'function') ps.cmd('hold_end');
        hideMobilePdOsd(dock);
        return;
      }
      if (gMode === 'scrub') {
        gMode = '';
        state.pdSuppressClickUntil = Date.now() + 450;
        if (ps && typeof ps.cmd === 'function') ps.cmd('seek', gTargetPos);
        hideMobilePdOsd(dock);
      }
    }

    stage.addEventListener('touchend', finishStageTouch, { passive: true });
    stage.addEventListener('touchcancel', finishStageTouch, { passive: true });

    stage.addEventListener('click', function (ev) {
      if (!M.isMobileNow()) return;
      if (state.pdSuppressClickUntil && Date.now() < state.pdSuppressClickUntil) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (dock.classList.contains('menu-on')) return;
      ev.preventDefault();
      ev.stopPropagation();

      var now = Date.now();
      var rect = stage.getBoundingClientRect();
      var relX = rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5;

      if (now - state.pdLastTap < 290 && Math.abs(ev.clientX - state.pdLastX) < 90) {
        clearTimeout(state.pdTapTimer);
        state.pdTapTimer = 0;
        state.pdLastTap = 0;
        if (MHWEB.playerSurface && typeof MHWEB.playerSurface.cmd === 'function') {
          if (relX < 0.30) {
            MHWEB.playerSurface.cmd('seek_rel', -10);
            showMobilePdOsd(dock, '« 10 秒');
          } else if (relX > 0.70) {
            MHWEB.playerSurface.cmd('seek_rel', 10);
            showMobilePdOsd(dock, '10 秒 »');
          } else {
            var wasPaused = !!(MHWEB.playerSurface.state && MHWEB.playerSurface.state.paused);
            MHWEB.playerSurface.cmd('toggle');
            showMobilePdOsd(dock, wasPaused ? '播放' : '暂停');
          }
        }
        return;
      }

      state.pdLastTap = now;
      state.pdLastX = ev.clientX;
      clearTimeout(state.pdTapTimer);
      state.pdTapTimer = setTimeout(function () {
        state.pdTapTimer = 0;
        setPdBars(dock, !dock.classList.contains('mh-pd-bars'));
      }, 240);
    }, true);
  }

  M.syncReaderState = syncReaderState;
  M.bindPlayerDockMobile = bindPlayerDockMobile;
})(typeof globalThis !== 'undefined' ? globalThis : window);
