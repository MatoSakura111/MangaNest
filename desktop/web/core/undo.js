/* 底部居中撤回提示条（window.MHUNDO）。
 *
 * 契约：
 *   push({ msg, undo, duration })：立即提示；点「撤回」调 undo() 并关闭。
 *     倒计时结束 / 点 × / 手势甩出（上拖 >= 36px、横滑 >= 60px、或快速轻甩）松手只关闭提示（不执行 undo）。
 *     duration 默认 6000ms；兼容旧调用 { label, ttl, group, count, mergeLabel }。
 *   defer({ msg, run, cancel, duration })：延迟执行。调用后立即返回，界面侧由调用方先移除；
 *     倒计时结束才真正 run()；期间点「撤回」则取消并调 cancel()；×/上拖只收起提示，
 *     任务仍会在到期时执行。pagehide / beforeunload 时立即 flush 所有未到期任务（关软件前不丢）。
 *     返回句柄 { cancel() }。
 *   多条提示：新条替换旧条；旧的 deferred 任务独立倒计时执行，不因提示被替换丢失。
 *   不监听 keydown（Esc 走 MHESC 栈，Ctrl+Z 走 core/base.js 的全局分发器）。
 */
(function () {
  'use strict';

  var DEFAULT_MS = 6000;
  var DRAG_CLOSE_PX = 36;    // 上拖位移阈值（兼容原测试）
  var DRAG_CLOSE_X = 60;     // 横滑位移阈值
  var DRAG_START_PX = 6;     // 超过此位移才进入拖动，避免普通点击被误判
  var FLICK_V = 0.5;         // 轻甩速度阈值（px/ms）
  var FLICK_MIN_PX = 10;     // 轻甩最小位移
  var host = null;
  var active = null;        // 当前唯一可视提示条
  var pending = [];         // 未到期的 defer 任务（与提示条生命周期解耦）
  var seq = 0;

  function win() { return typeof window !== 'undefined' ? window : null; }

  function notify(text) {
    try {
      var w = win();
      if (w && typeof w.toast === 'function') w.toast(text, 3200);
    } catch (e) { /* 提示失败不影响主流程 */ }
  }

  function durationOf(opts) {
    var d = Number(opts && (opts.duration != null ? opts.duration : opts.ttl));
    return (isFinite(d) && d > 0) ? d : DEFAULT_MS;
  }

  function ensureHost() {
    if (typeof document === 'undefined' || !document.body) return null;
    if (host && host.parentNode) return host;
    host = document.createElement('div');
    host.id = 'undoStack';
    host.className = 'mhundo-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
    return host;
  }

  function removeEl(item) {
    var el = item && item.el;
    if (!el) return;
    if (el.parentNode && el.parentNode.removeChild) el.parentNode.removeChild(el);
    else if (host && host.removeChild) { try { host.removeChild(el); } catch (e) { } }
    item.el = null;
  }

  function dismiss(item) {
    if (!item || item.closed) return;
    item.closed = true;
    item.removed = true;
    if (item.kind === 'push' && item.timer) {
      clearTimeout(item.timer);
      item.timer = 0;
    }
    removeEl(item);
    if (active === item) active = null;
  }

  function triggerUndo(item) {
    if (!item || item.closed) return;
    if (item.kind === 'defer') {
      cancelTask(item.task);
      return;
    }
    var fn = item.undo;
    dismiss(item);
    if (typeof fn !== 'function') return;
    try {
      var r = fn();
      if (r && typeof r.then === 'function') {
        r.catch(function (e) { notify('撤回失败：' + ((e && e.message) || e)); });
      }
    } catch (e) {
      notify('撤回失败：' + ((e && e.message) || e));
    }
  }

  function cancelTask(task) {
    if (!task || task.state !== 'pending') return;
    task.state = 'cancelled';
    if (task.timer) { clearTimeout(task.timer); task.timer = 0; }
    var i = pending.indexOf(task);
    if (i >= 0) pending.splice(i, 1);
    if (active && active.task === task) dismiss(active);
    if (typeof task.cancel === 'function') {
      try {
        var r = task.cancel();
        if (r && typeof r.then === 'function') {
          r.catch(function (e) { notify('撤回失败：' + ((e && e.message) || e)); });
        }
      } catch (e) {
        notify('撤回失败：' + ((e && e.message) || e));
      }
    }
  }

  function executeTask(task) {
    if (!task || task.state !== 'pending') return;
    task.state = 'done';
    if (task.timer) { clearTimeout(task.timer); task.timer = 0; }
    var i = pending.indexOf(task);
    if (i >= 0) pending.splice(i, 1);
    if (active && active.task === task) dismiss(active);
    try {
      var r = task.run();
      if (r && typeof r.catch === 'function') {
        r.catch(function (e) { notify('操作失败：' + ((e && e.message) || e)); });
      }
    } catch (e) {
      notify('操作失败：' + ((e && e.message) || e));
    }
  }

  function flushAll() {
    pending.slice().forEach(function (task) { executeTask(task); });
  }

  function bindDrag(item, el) {
    var drag = null;
    var suppressClickOnce = false;

    function nowMs() {
      try {
        if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
          return performance.now();
        }
      } catch (e) { }
      return Date.now();
    }

    function isInteractive(t) {
      if (!t) return false;
      if (t.tagName === 'BUTTON' || t.tagName === 'A') return true;
      return typeof t.closest === 'function' && !!t.closest('button, a');
    }

    function clearInline() {
      if (el.style) { el.style.transform = ''; el.style.opacity = ''; }
    }

    function onDown(ev) {
      var t = ev && ev.target;
      // 点在「撤回」按钮或交互子元素上：不启动拖拽，保证点击照常执行
      if (isInteractive(t)) return;
      var x = Number(ev && ev.clientX) || 0;
      var y = Number(ev && ev.clientY) || 0;
      drag = {
        id: ev && ev.pointerId,
        startX: x, startY: y,
        dx: 0, dy: 0,
        lastX: x, lastY: y,
        lastT: nowMs(),
        vx: 0, vy: 0,
        moved: false
      };
      suppressClickOnce = false;
      if (el.setPointerCapture && ev && ev.pointerId != null) {
        try { el.setPointerCapture(ev.pointerId); } catch (e) { }
      }
    }

    function onMove(ev) {
      if (!drag) return;
      if (ev && drag.id != null && ev.pointerId != null && ev.pointerId !== drag.id) return;
      var x = Number(ev && ev.clientX) || 0;
      var y = Number(ev && ev.clientY) || 0;
      var dx = x - drag.startX;
      var dy = y - drag.startY;
      // 速度采样（最近两次位移/时间差，dt=0 时安全跳过避免除零）
      var t = nowMs();
      var dt = t - drag.lastT;
      if (dt > 0) {
        drag.vx = (x - drag.lastX) / dt;
        drag.vy = (y - drag.lastY) / dt;
      }
      drag.lastX = x; drag.lastY = y; drag.lastT = t;
      drag.dx = dx; drag.dy = dy;

      if (!drag.moved) {
        if (Math.abs(dx) <= DRAG_START_PX && Math.abs(dy) <= DRAG_START_PX) return;
        drag.moved = true;
        if (el.classList && el.classList.add) el.classList.add('mhundo-drag');
      }
      // 纯跟手位移（x、y 都跟随），向上的部分叠加淡出
      if (el.style) {
        el.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        el.style.opacity = dy < 0 ? String(1 - Math.min(1, (-dy) / DRAG_CLOSE_PX) * 0.55) : '';
      }
    }

    function onUp(ev) {
      if (!drag) return;
      var d = drag;
      drag = null;
      var dx = (ev && ev.clientX != null) ? ((Number(ev.clientX) || 0) - d.startX) : d.dx;
      var dy = (ev && ev.clientY != null) ? ((Number(ev.clientY) || 0) - d.startY) : d.dy;
      if (el.releasePointerCapture && d.id != null) {
        try { el.releasePointerCapture(d.id); } catch (e) { }
      }
      if (el.classList && el.classList.remove) el.classList.remove('mhundo-drag');
      clearInline();

      var close = false;
      if (-dy >= DRAG_CLOSE_PX) close = true;                                   // 上拖 >=36
      else if (Math.abs(dx) >= DRAG_CLOSE_X) close = true;                      // 横滑 >=60
      else if (Math.abs(d.vx) >= FLICK_V && Math.abs(dx) >= FLICK_MIN_PX) close = true; // 横向轻甩
      else if (d.vy <= -FLICK_V && dy <= -FLICK_MIN_PX) close = true;           // 向上轻甩

      if (close) {
        dismiss(item);
        return;
      }
      // 未达阈值：平滑归位（不回弹、不消失）；若确有拖动，抑制紧接的 click 误触发
      if (d.moved) suppressClickOnce = true;
    }

    function onCancel() {
      drag = null;
      if (el.classList && el.classList.remove) el.classList.remove('mhundo-drag');
      clearInline();
    }

    function onClickCapture(ev) {
      if (!suppressClickOnce) return;
      suppressClickOnce = false;
      if (ev && ev.preventDefault) ev.preventDefault();
      if (ev && ev.stopPropagation) ev.stopPropagation();
    }

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
    if (el.addEventListener) el.addEventListener('click', onClickCapture, true);
  }

  function mountItem(item) {
    if (active) dismiss(active);
    var h = ensureHost();
    if (!h) return false;

    var el = document.createElement('div');
    /* 保留 undo-item 类与 __mhUndoDismiss/__mhUndoPause 钩子：移动端 shim 的
       上滑关闭按 #undoStack .undo-item 查找（移动端重做前先兼容，不另起第二套）。 */
    el.className = 'mhundo-item undo-item';
    el.__mhUndoDismiss = function () { dismiss(item); };
    el.__mhUndoPause = function (paused) {
      if (item.kind !== 'push' || item.closed) return;
      if (paused) {
        if (item.timer) { clearTimeout(item.timer); item.timer = 0; }
        var left = (item.remaining != null ? item.remaining : item.duration) - (Date.now() - (item.startedAt || Date.now()));
        item.remaining = Math.max(800, left);
      } else {
        restartProgress(item, item.remaining != null ? item.remaining : item.duration);
      }
    };

    var body = document.createElement('div');
    body.className = 'mhundo-body';

    var txt = document.createElement('div');
    txt.className = 'mhundo-txt';
    var msgEl = document.createElement('span');
    msgEl.className = 'mhundo-msg';
    msgEl.textContent = item.msg;
    txt.appendChild(msgEl);
    if (item.kind === 'defer') {
      var sub = document.createElement('span');
      sub.className = 'mhundo-sub';
      sub.textContent = Math.max(1, Math.round(item.duration / 1000)) + ' 秒后执行';
      txt.appendChild(sub);
    }
    body.appendChild(txt);

    if (item.kind === 'push' && typeof item.undo === 'function') {
      var undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'mhundo-undo';
      undoBtn.textContent = '撤回';
      undoBtn.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        triggerUndo(item);
      });
      body.appendChild(undoBtn);
      item.undoBtn = undoBtn;
    } else if (item.kind === 'defer') {
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'mhundo-undo';
      cancelBtn.textContent = '撤回';
      cancelBtn.addEventListener('click', function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        triggerUndo(item);
      });
      body.appendChild(cancelBtn);
      item.undoBtn = cancelBtn;
    }

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mhundo-x';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      dismiss(item);
    });
    body.appendChild(closeBtn);

    var prog = document.createElement('div');
    prog.className = 'mhundo-prog';
    var bar = document.createElement('i');
    bar.className = 'mhundo-bar';
    if (bar.style) bar.style.animationDuration = item.duration + 'ms';
    prog.appendChild(bar);

    el.appendChild(body);
    el.appendChild(prog);
    bindDrag(item, el);

    item.el = el;
    item.msgEl = msgEl;
    item.bar = bar;
    item.closed = false;
    item.removed = false;
    active = item;
    h.appendChild(el);
    return true;
  }

  function restartProgress(item, duration) {
    item.duration = duration;
    item.startedAt = Date.now();
    item.remaining = duration;
    if (item.timer) { clearTimeout(item.timer); item.timer = 0; }
    if (item.bar && item.bar.style) {
      item.bar.style.animation = 'none';
      try { if (item.bar.offsetWidth != null) void item.bar.offsetWidth; } catch (e) { }
      item.bar.style.animation = '';
      item.bar.style.animationDuration = duration + 'ms';
    }
    item.timer = setTimeout(function () { dismiss(item); }, duration);
  }

  function push(opts) {
    if (!opts) return null;
    var undoFn = typeof opts.undo === 'function' ? opts.undo : null;
    var msg = String(opts.msg != null ? opts.msg : (opts.label != null ? opts.label : '操作已完成'));
    var duration = durationOf(opts);
    var group = opts.group ? String(opts.group) : '';

    if (group && active && active.kind === 'push' && active.group === group && !active.closed) {
      var oldUndo = active.undo;
      var newUndo = undoFn;
      active.count = (active.count || 1) + (Number(opts.count) || 1);
      active.msg = (typeof opts.mergeLabel === 'function')
        ? String(opts.mergeLabel(active.count)) : msg;
      active.label = active.msg;
      active.undo = function () {
        var r1 = newUndo ? newUndo() : undefined;
        return Promise.resolve(r1).then(function () {
          if (oldUndo) return oldUndo();
        });
      };
      if (active.msgEl) active.msgEl.textContent = active.msg;
      restartProgress(active, duration);
      return active;
    }

    var item = {
      kind: 'push',
      msg: msg,
      label: msg,
      undo: undoFn,
      duration: duration,
      group: group,
      count: Number(opts.count) || 1,
      timer: 0,
      el: null,
      closed: false,
      removed: false
    };
    if (!mountItem(item)) return null;
    item.startedAt = Date.now();
    item.remaining = duration;
    item.timer = setTimeout(function () { dismiss(item); }, duration);
    return item;
  }

  function defer(opts) {
    opts = opts || {};
    if (typeof opts.run !== 'function') return { cancel: function () { } };
    var msg = String(opts.msg != null ? opts.msg : (opts.label != null ? opts.label : '操作已完成'));
    var duration = durationOf(opts);
    var task = {
      id: ++seq,
      msg: msg,
      run: opts.run,
      cancel: typeof opts.cancel === 'function' ? opts.cancel : null,
      duration: duration,
      timer: 0,
      state: 'pending'
    };
    pending.push(task);
    var item = {
      kind: 'defer',
      msg: msg,
      duration: duration,
      task: task,
      timer: 0,
      el: null,
      closed: false,
      removed: false
    };
    task.item = item;
    if (!mountItem(item)) {
      /* 没有 DOM（如纯逻辑环境）也照常倒计时执行 */
    }
    task.timer = setTimeout(function () { executeTask(task); }, duration);
    return { cancel: function () { cancelTask(task); } };
  }

  function has() {
    if (active && (active.kind === 'defer' || typeof active.undo === 'function')) return true;
    return pending.length > 0;
  }

  function undoLatest() {
    if (active && (active.kind === 'defer' || typeof active.undo === 'function')) {
      triggerUndo(active);
      return;
    }
    if (pending.length) cancelTask(pending[pending.length - 1]);
  }

  function clear() {
    if (active) dismiss(active);
  }

  var api = {
    push: push,
    defer: defer,
    has: has,
    undoLatest: undoLatest,
    clear: clear,
    flush: flushAll,
    DRAG_CLOSE_PX: DRAG_CLOSE_PX
  };

  var w = win();
  if (w) {
    /* 旧 core.js 里曾内联一份 MHUNDO；无论加载先后都以本模块为唯一实现。 */
    try {
      Object.defineProperty(w, 'MHUNDO', {
        configurable: true,
        enumerable: true,
        get: function () { return api; },
        set: function () { }
      });
    } catch (e) {
      try { w.MHUNDO = api; } catch (e2) { }
    }
    if (typeof w.addEventListener === 'function') {
      w.addEventListener('pagehide', flushAll);
      w.addEventListener('beforeunload', flushAll);
    }
  }
})();
