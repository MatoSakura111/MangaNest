/* 通用生命周期容器：只给有明确打开/关闭生命周期的功能面使用。
   - interval 默认不随 document.hidden 挂起；只有显式 { pauseWhenHidden: true } 才暂停并在恢复可见时补跑一次。
   - 请求取消通过实例信号 scope.signal 传给现有 api()/post()，不在这里另写网络函数。 */
window.MHSCOPE = (function () {
  'use strict';

  function create(label) {
    var disposed = false;
    var intervals = [];
    var timeouts = [];
    var rafs = [];
    var listeners = [];
    var observers = [];
    var cleanups = [];
    var ac = typeof AbortController === 'function' ? new AbortController() : null;

    function findAndRemove(arr, item) {
      var i = arr.indexOf(item);
      if (i >= 0) arr.splice(i, 1);
    }

    function onVisibility() {
      var hidden = !!(typeof document !== 'undefined' && document.hidden);
      intervals.forEach(function (rec) {
        if (!rec.pauseWhenHidden || disposed) return;
        if (hidden) {
          if (rec.timer) { clearInterval(rec.timer); rec.timer = 0; }
        } else if (!rec.timer) {
          rec.start();
          try { rec.fn(); } catch (e) { }
        }
      });
    }

    function on(target, type, fn, opts) {
      if (disposed || !target || typeof target.addEventListener !== 'function') return function () { };
      target.addEventListener(type, fn, opts);
      var rec = { target: target, type: type, fn: fn, opts: opts };
      listeners.push(rec);
      return function off() {
        var idx = listeners.indexOf(rec);
        if (idx < 0) return;
        listeners.splice(idx, 1);
        try { target.removeEventListener(type, fn, opts); } catch (e) { }
      };
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      on(document, 'visibilitychange', onVisibility);
    }

    var api = {
      label: label || '',
      get signal() { return ac ? ac.signal : null; },
      get alive() { return !disposed; },
      interval: function (fn, ms, opts) {
        if (disposed) return 0;
        opts = opts || {};
        var rec = { fn: fn, ms: ms, pauseWhenHidden: !!opts.pauseWhenHidden, timer: 0 };
        rec.start = function () {
          if (rec.timer || disposed) return;
          rec.timer = setInterval(rec.fn, rec.ms);
        };
        rec.stop = function () {
          if (rec.timer) { clearInterval(rec.timer); rec.timer = 0; }
        };
        intervals.push(rec);
        if (!(rec.pauseWhenHidden && typeof document !== 'undefined' && document.hidden)) rec.start();
        return rec;
      },
      timeout: function (fn, ms) {
        if (disposed) return 0;
        var rec = { id: 0 };
        rec.id = setTimeout(function () {
          findAndRemove(timeouts, rec);
          if (!disposed) fn();
        }, ms);
        timeouts.push(rec);
        return rec.id;
      },
      raf: function (fn) {
        if (disposed || typeof requestAnimationFrame !== 'function') return 0;
        var rec = { id: 0 };
        rec.id = requestAnimationFrame(function (ts) {
          findAndRemove(rafs, rec);
          if (!disposed) fn(ts);
        });
        rafs.push(rec);
        return rec.id;
      },
      loop: function (fn) {
        if (disposed) return;
        function step(ts) {
          if (disposed) return;
          fn(ts);
          if (!disposed) api.raf(step);
        }
        api.raf(step);
      },
      on: on,
      observe: function (target, cb, opts) {
        if (disposed || typeof MutationObserver !== 'function' || !target) return null;
        var mo = new MutationObserver(cb);
        mo.observe(target, opts);
        observers.push(mo);
        return mo;
      },
      onCleanup: function (fn) {
        if (disposed) return;
        if (typeof fn === 'function') cleanups.push(fn);
      },
      dispose: function () {
        if (disposed) return;
        disposed = true;
        for (var c = cleanups.length - 1; c >= 0; c--) {
          try { cleanups[c](); } catch (e) { }
        }
        cleanups = [];
        intervals.forEach(function (rec) { if (rec.timer) { clearInterval(rec.timer); rec.timer = 0; } });
        intervals = [];
        timeouts.forEach(function (rec) { clearTimeout(rec.id); });
        timeouts = [];
        rafs.forEach(function (rec) { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rec.id); });
        rafs = [];
        listeners.slice().forEach(function (rec) {
          try { rec.target.removeEventListener(rec.type, rec.fn, rec.opts); } catch (e) { }
        });
        listeners = [];
        observers.forEach(function (mo) { try { mo.disconnect(); } catch (e) { } });
        observers = [];
        if (ac) { try { ac.abort(); } catch (e) { } }
      }
    };
    return api;
  }

  return { create: create };
})();