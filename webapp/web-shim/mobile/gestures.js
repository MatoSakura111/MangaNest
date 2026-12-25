/**
 * MangaNest Web Mobile — Swipe-dismiss engines for bottom sheets, side drawers,
 * and 3-way dismissible floating toasts/notifications (down / left / right).
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  function ensureGrabHandle(container) {
    if (!container) return null;
    var existing = container.querySelector(':scope > .mh-sheet-grab, :scope > .mh-csheet-grab');
    if (existing) return existing;
    var wrap = document.createElement('div');
    wrap.className = 'mh-sheet-grab';
    var pill = document.createElement('span');
    pill.className = 'mh-sheet-pill';
    wrap.appendChild(pill);
    container.insertBefore(wrap, container.firstChild);
    return wrap;
  }

  function attachSwipeDismiss(panel, opts) {
    if (!panel || panel.__mhSwipeDismissBound) return;
    panel.__mhSwipeDismissBound = true;
    opts = opts || {};

    var startY = 0;
    var startX = 0;
    var startT = 0;
    var dy = 0;
    var tracking = false;
    var lockedAxis = '';

    function getScroller(target) {
      var el = target;
      while (el && el !== panel) {
        if (el.scrollHeight > el.clientHeight + 2) {
          var ov = '';
          try { ov = getComputedStyle(el).overflowY; } catch (e) { }
          if (ov === 'auto' || ov === 'scroll') return el;
        }
        el = el.parentNode;
      }
      return panel.scrollHeight > panel.clientHeight + 2 ? panel : null;
    }

    function isHandleZone(target) {
      return !!(target && target.closest && target.closest('.mh-sheet-grab, .mh-csheet-grab, .mh-csheet-head, .rvp-head'));
    }

    panel.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow()) return;
      if (!ev.touches || ev.touches.length !== 1) { cancel(); return; }
      if (typeof opts.isOpen === 'function' && !opts.isOpen()) return;
      var t = ev.target;
      if (t && t.closest && t.closest('input[type=range]')) return;
      var inHandle = isHandleZone(t);
      var sc = inHandle ? null : getScroller(t);
      if (sc && sc.scrollTop > 2) return;
      tracking = true;
      lockedAxis = inHandle ? 'y' : '';
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
      startT = Date.now();
      dy = 0;
    }, { passive: true });

    panel.addEventListener('touchmove', function (ev) {
      if (!tracking || !ev.touches || !ev.touches[0]) return;
      var dx = ev.touches[0].clientX - startX;
      var rawY = ev.touches[0].clientY - startY;

      if (!lockedAxis) {
        if (Math.abs(rawY) < 6 && Math.abs(dx) < 6) return;
        if (rawY > 0 && Math.abs(rawY) >= Math.abs(dx) * 1.15) {
          lockedAxis = 'y';
          startT = Date.now();
        } else {
          tracking = false;
          return;
        }
      }
      if (lockedAxis !== 'y') return;

      var delta = rawY < 0 ? rawY * 0.14 : rawY;
      dy = delta;
      panel.classList.add('dragging');
      panel.style.transform = 'translateY(' + Math.round(delta) + 'px)';
      if (delta > 6 && ev.cancelable) ev.preventDefault();
    }, { passive: false });

    function finish() {
      if (!tracking) return;
      tracking = false;
      var wasDragging = panel.classList.contains('dragging');
      panel.classList.remove('dragging');
      if (!wasDragging) return;
      var elapsed = Math.max(1, Date.now() - startT);
      var velocity = dy / elapsed;
      panel.style.transform = '';
      if (dy > 72 || (dy > 30 && velocity > 0.4)) {
        if (typeof opts.onDismiss === 'function') opts.onDismiss();
      }
    }

    /* touchcancel / 多指：只复位，不 dismiss */
    function cancel() {
      tracking = false;
      lockedAxis = '';
      dy = 0;
      panel.classList.remove('dragging');
      panel.style.transform = '';
    }

    panel.addEventListener('touchend', finish, { passive: true });
    panel.addEventListener('touchcancel', cancel, { passive: true });
  }

  function isInHorizontalScroller(target, stopAt) {
    var el = target;
    while (el && el !== stopAt && el !== document.body && el.nodeType === 1) {
      try {
        if (el.scrollWidth > el.clientWidth + 8) {
          var ox = getComputedStyle(el).overflowX;
          if (ox === 'auto' || ox === 'scroll') return true;
        }
      } catch (e) { }
      el = el.parentNode;
    }
    return false;
  }

  function attachSideSwipeDismiss(panel, side, opts) {
    if (!panel || panel.__mhSideSwipeBound) return;
    panel.__mhSideSwipeBound = true;
    opts = opts || {};

    var startX = 0;
    var startY = 0;
    var startT = 0;
    var dx = 0;
    var tracking = false;
    var locked = false;
    var lastDismissTs = 0;

    panel.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow()) return;
      if (!ev.touches || ev.touches.length !== 1) { cancel(); return; }
      if (typeof opts.isOpen === 'function' && !opts.isOpen()) return;
      var t = ev.target;
      if (t && t.closest && t.closest('input, textarea, select')) return;
      if (isInHorizontalScroller(t, panel)) return;
      tracking = true;
      locked = false;
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
      startT = Date.now();
      dx = 0;
    }, { passive: true });

    panel.addEventListener('touchmove', function (ev) {
      if (!tracking || !ev.touches || !ev.touches[0]) return;
      var rawX = ev.touches[0].clientX - startX;
      var rawY = ev.touches[0].clientY - startY;
      var validDir = side === 'left' ? rawX < 0 : rawX > 0;
      if (!locked) {
        if (Math.abs(rawX) < 8 && Math.abs(rawY) < 8) return;
        if (validDir && Math.abs(rawX) > Math.abs(rawY) * 1.2) {
          locked = true;
          startT = Date.now();
        } else {
          tracking = false;
          return;
        }
      }
      dx = side === 'left' ? Math.min(0, rawX) : Math.max(0, rawX);
      panel.classList.add('dragging');
      panel.style.transform = 'translateX(' + Math.round(dx) + 'px)';
      if (ev.cancelable) ev.preventDefault();
    }, { passive: false });

    function finish() {
      if (!tracking) return;
      tracking = false;
      var wasDragging = panel.classList.contains('dragging');
      panel.classList.remove('dragging');
      if (!wasDragging) return;
      var dist = Math.abs(dx);
      var velocity = dist / Math.max(1, Date.now() - startT);
      panel.style.transform = '';
      if (dist > 72 || (dist > 28 && velocity > 0.38)) {
        var now = Date.now();
        if (now - lastDismissTs < 400) return;
        lastDismissTs = now;
        if (typeof opts.onDismiss === 'function') opts.onDismiss();
      }
    }

    /* touchcancel / 多指：只复位，不 dismiss */
    function cancel() {
      tracking = false;
      locked = false;
      dx = 0;
      panel.classList.remove('dragging');
      panel.style.transform = '';
    }

    panel.addEventListener('touchend', finish, { passive: true });
    panel.addEventListener('touchcancel', cancel, { passive: true });
  }

  /**
   * Pure 3-way swipe-dismiss evaluator for mobile floating toasts & banners (unit-tested).
   * Swiping down (dy > 0), left (dx < 0), or right (dx > 0) clears immediately;
   * upward drags never dismiss (subtle rubber-band only).
   */
  function evalToastSwipeDismiss(dx, dy, elapsedMs) {
    var x = Number(dx) || 0;
    var y = Number(dy) || 0;
    var dt = Math.max(1, Number(elapsedMs) || 1);
    var ax = Math.abs(x);
    var ay = Math.abs(y);
    if (ax >= ay) {
      var vx = ax / dt;
      if (ax >= 44 || (ax >= 18 && vx >= 0.35)) {
        return { dismiss: true, dir: x < 0 ? 'left' : 'right' };
      }
      return { dismiss: false, dir: '' };
    }
    if (y > 0) {
      var vy = y / dt;
      if (y >= 34 || (y >= 14 && vy >= 0.30)) {
        return { dismiss: true, dir: 'down' };
      }
    }
    return { dismiss: false, dir: '' };
  }

  function attachToastSwipeDismiss(el, opts) {
    if (!el || el.__mhToastSwipeBound) return;
    el.__mhToastSwipeBound = true;
    opts = opts || {};

    var startX = 0;
    var startY = 0;
    var startT = 0;
    var lastDx = 0;
    var lastDy = 0;
    var tracking = false;
    var dragging = false;
    var axis = '';
    var flyTimer = 0;

    function buildTransform(tx, ty) {
      if (opts.centerX) {
        return 'translate3d(calc(-50% + ' + Math.round(tx) + 'px), ' + Math.round(ty) + 'px, 0)';
      }
      return 'translate3d(' + Math.round(tx) + 'px, ' + Math.round(ty) + 'px, 0)';
    }

    function buildFlyTransform(dir) {
      if (dir === 'left') return opts.centerX ? 'translate3d(-165%, 0, 0)' : 'translate3d(-120%, 0, 0)';
      if (dir === 'right') return opts.centerX ? 'translate3d(65%, 0, 0)' : 'translate3d(120%, 0, 0)';
      return opts.centerX ? 'translate3d(-50%, 60px, 0)' : 'translate3d(0, 60px, 0)';
    }

    function prefersReducedMotion() {
      try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
      catch (e) { return false; }
    }

    el.addEventListener('touchstart', function (ev) {
      if (!M.isMobileNow()) return;
      if (!ev.touches || ev.touches.length !== 1) { cancel(); return; }
      if (typeof opts.isOpen === 'function' && !opts.isOpen()) return;
      cancel();
      tracking = true;
      dragging = false;
      axis = '';
      startX = ev.touches[0].clientX;
      startY = ev.touches[0].clientY;
      startT = Date.now();
      lastDx = 0;
      lastDy = 0;
    }, { passive: true });

    el.addEventListener('touchmove', function (ev) {
      if (!tracking || !ev.touches || !ev.touches[0]) return;
      var rawX = ev.touches[0].clientX - startX;
      var rawY = ev.touches[0].clientY - startY;

      if (!axis) {
        if (Math.abs(rawX) < 6 && Math.abs(rawY) < 6) return;
        axis = Math.abs(rawX) >= Math.abs(rawY) ? 'x' : 'y';
        dragging = true;
        el.classList.add('mh-toast-dragging');
        if (typeof opts.onPause === 'function') opts.onPause(true);
      }

      if (axis === 'x') {
        lastDx = rawX;
        lastDy = 0;
        el.style.transform = buildTransform(rawX, 0);
        el.style.opacity = String(Math.max(0.18, 1 - Math.abs(rawX) / 180));
      } else {
        lastDx = 0;
        lastDy = rawY;
        var visualY = rawY < 0 ? rawY * 0.18 : rawY;
        el.style.transform = buildTransform(0, visualY);
        el.style.opacity = rawY > 0 ? String(Math.max(0.18, 1 - rawY / 110)) : '1';
      }
      if (ev.cancelable) ev.preventDefault();
    }, { passive: false });

    function finish() {
      if (!tracking) return;
      tracking = false;
      el.classList.remove('mh-toast-dragging');
      if (!dragging) return;
      dragging = false;

      el.dataset.mhSwiped = '1';
      setTimeout(function () { delete el.dataset.mhSwiped; }, 320);

      var decision = evalToastSwipeDismiss(
        axis === 'x' ? lastDx : 0,
        axis === 'y' ? lastDy : 0,
        Date.now() - startT
      );

      if (decision.dismiss) {
        if (prefersReducedMotion()) {
          el.style.transform = '';
          el.style.opacity = '';
          if (typeof opts.onDismiss === 'function') opts.onDismiss(decision.dir);
          return;
        }
        el.classList.add('mh-toast-flyout');
        el.style.transform = buildFlyTransform(decision.dir);
        el.style.opacity = '0';
        flyTimer = setTimeout(function () {
          flyTimer = 0;
          el.classList.remove('mh-toast-flyout');
          el.style.transform = '';
          el.style.opacity = '';
          if (typeof opts.onDismiss === 'function') opts.onDismiss(decision.dir);
        }, 165);
        return;
      }

      el.style.transform = '';
      el.style.opacity = '';
      if (typeof opts.onPause === 'function') opts.onPause(false);
    }

    /* touchcancel / 多指 / 飞出中再触摸：只复位，不 dismiss */
    function cancel() {
      if (flyTimer) { clearTimeout(flyTimer); flyTimer = 0; }
      tracking = false;
      dragging = false;
      axis = '';
      el.classList.remove('mh-toast-dragging');
      el.classList.remove('mh-toast-flyout');
      el.style.transform = '';
      el.style.opacity = '';
      if (typeof opts.onPause === 'function') opts.onPause(false);
    }

    el.addEventListener('touchend', finish, { passive: true });
    el.addEventListener('touchcancel', cancel, { passive: true });
  }

  function syncMobileToastSwipeTargets() {
    if (typeof document === 'undefined' || !M.isMobileNow()) return;
    var toastEl = document.getElementById('toast');
    if (toastEl) {
      attachToastSwipeDismiss(toastEl, {
        centerX: true,
        isOpen: function () { return toastEl.classList.contains('show'); },
        onPause: function (paused) {
          if (typeof root.toast === 'function') {
            if (paused && typeof root.toast.pause === 'function') root.toast.pause();
            else if (!paused && typeof root.toast.resume === 'function') root.toast.resume();
          }
        },
        onDismiss: function () {
          if (typeof root.toast === 'function' && typeof root.toast.clear === 'function') root.toast.clear();
          else toastEl.classList.remove('show');
        },
      });
    }

    var undoItems = document.querySelectorAll('#undoStack .undo-item');
    for (var i = 0; i < undoItems.length; i += 1) {
      (function (item) {
        attachToastSwipeDismiss(item, {
          centerX: false,
          isOpen: function () { return item.classList.contains('show'); },
          onPause: function (paused) {
            if (typeof item.__mhUndoPause === 'function') item.__mhUndoPause(paused);
          },
          onDismiss: function () {
            if (typeof item.__mhUndoDismiss === 'function') item.__mhUndoDismiss();
            else if (item.parentNode) item.parentNode.removeChild(item);
          },
        });
      })(undoItems[i]);
    }

    var swBar = document.getElementById('mhSwUpdateBar');
    if (swBar) {
      attachToastSwipeDismiss(swBar, {
        centerX: true,
        isOpen: function () { return swBar.isConnected; },
        onDismiss: function () { if (swBar.parentNode) swBar.parentNode.removeChild(swBar); },
      });
    }

    var osAsk = document.getElementById('osSwitchAsk');
    if (osAsk) {
      attachToastSwipeDismiss(osAsk, {
        centerX: false,
        isOpen: function () { return osAsk.isConnected; },
        onDismiss: function () {
          var noBtn = osAsk.querySelector('[data-oss="no"]');
          if (noBtn) noBtn.click();
          else if (osAsk.parentNode) osAsk.parentNode.removeChild(osAsk);
        },
      });
    }
  }

  function decorateRtFly(fly) {
    if (!fly || !M.isMobileNow()) return;
    if (!fly.querySelector(':scope > .mh-rt-head')) {
      var head = document.createElement('div');
      head.className = 'mh-rt-head';
      var title = document.createElement('b');
      title.textContent = '分类与筛选';
      var xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.className = 'ghost iconbtn mh-rt-close';
      xBtn.setAttribute('aria-label', '返回');
      xBtn.appendChild(M.backIcon ? M.backIcon(20) : M.icon('arrowBack'));
      xBtn.addEventListener('click', function () {
        if (root.MHRT && typeof root.MHRT.close === 'function') root.MHRT.close();
        else fly.classList.remove('open');
        if (M.syncGlobalScrim) M.syncGlobalScrim();
      });
      head.appendChild(title);
      head.appendChild(xBtn);
      fly.insertBefore(head, fly.firstChild);
    }
    attachSideSwipeDismiss(fly, 'left', {
      isOpen: function () { return fly.classList.contains('open'); },
      onDismiss: function () {
        if (root.MHRT && typeof root.MHRT.close === 'function') root.MHRT.close();
        else fly.classList.remove('open');
        if (M.syncGlobalScrim) M.syncGlobalScrim();
      },
    });
  }

  function decorateSpDrawer(sp) {
    if (!sp || !M.isMobileNow()) return;
    var inner = sp.querySelector('.qdrawer-in');
    if (!inner) return;
    attachSideSwipeDismiss(inner, 'right', {
      isOpen: function () { return sp.classList.contains('open'); },
      onDismiss: function () {
        if (root.PANEL && typeof root.PANEL.close === 'function') root.PANEL.close();
        else sp.classList.remove('open');
        if (M.syncGlobalScrim) M.syncGlobalScrim();
      },
    });
  }

  function decorateCtxMenu(menuEl, closeFn) {
    if (!menuEl || !M.isMobileNow()) return;
    ensureGrabHandle(menuEl);
    attachSwipeDismiss(menuEl, {
      isOpen: function () { return menuEl.classList.contains('show'); },
      onDismiss: function () {
        closeFn();
        if (M.syncGlobalScrim) M.syncGlobalScrim();
      },
    });
  }

  M.ensureGrabHandle = ensureGrabHandle;
  M.attachSwipeDismiss = attachSwipeDismiss;
  M.attachSideSwipeDismiss = attachSideSwipeDismiss;
  M.evalToastSwipeDismiss = evalToastSwipeDismiss;
  M.attachToastSwipeDismiss = attachToastSwipeDismiss;
  M.syncMobileToastSwipeTargets = syncMobileToastSwipeTargets;
  M.decorateRtFly = decorateRtFly;
  M.decorateSpDrawer = decorateSpDrawer;
  M.decorateCtxMenu = decorateCtxMenu;
})(typeof globalThis !== 'undefined' ? globalThis : window);
