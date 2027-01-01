/* ============================================================================
   拖动框选（视觉矩形 · 第四版）
   ----------------------------------------------------------------------------
   · 左键按下拖动超过 4px 立即进入框选；起点卡为锚点。
   · 矩形 = 锚点卡到当前鼠标；矩形碰到卡片即处理（不要求越过卡片中心）。
   · 矩形内统一落到起点反选状态：
     起点原本未勾选 → 矩形内勾选；起点原本已勾选 → 矩形内取消。
   · 矩形外保持不动，不做离开恢复、不做四边形/PATH 退化。
   · 自动滚动：56px 热区，rAF 每帧 1~8px；累计滚 12px 重算一次。
   · 空白起笔取最近的卡；短按不改状态；拖完吞 click；只认鼠标左键。
   ============================================================================ */
'use strict';

var MARQUEE = (function () {
  var THRESH = 4;      // 位移小于这个值算点击
  var EDGE = 56;       // 自动滚动热区高度
  var MAXV = 8;        // 每帧最大滚动 px
  var MINV = 1.2;      // 每帧最小滚动 px
  var SCROLL_STEP = 12; // 累计滚这么多 px 重算一次

  function findScroller(el) {
    for (var p = el; p && p !== document.body; p = p.parentElement) {
      var s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowY)) return p;
    }
    return document.scrollingElement || document.documentElement;
  }

  /* 单实例所有权门禁：只允许当前可见页签的网格占用全局 MARQUEE。
     动画库/回收站/缓存/上传页等非活动面板的异步初始化或重挂不能抢占，
     否则启动时后完成的初始化会把漫画库句柄顶掉，拖选要切页才恢复。 */
  function isBoxActive(box) {
    if (!box || typeof box.closest !== 'function') return true;
    if (typeof document === 'undefined' || !document.body) return true;
    var sec = box.closest('section[id^="tab-"]');
    if (!sec || !sec.id || sec.id.indexOf('tab-') !== 0) return true;
    var tab = '';
    try {
      tab = (document.body.dataset && document.body.dataset.tab)
        || (document.body.getAttribute && document.body.getAttribute('data-tab')) || '';
    } catch (e) { tab = ''; }
    var owner = tab || 'lib';   /* 启动首帧默认落漫画库 */
    return sec.id === 'tab-' + owner;
  }

  var activeHandle = null;
  var activeBox = null;

  function attach(box, itemSel, hooks) {
    if (!box) return null;
    if (!isBoxActive(box)) return null;
    if (activeHandle && activeBox === box && box.dataset.mq) return activeHandle;
    /* FE-18: detach previous instance before re-attaching so window/document listeners do not leak on re-render. */
    if (activeHandle) { try { activeHandle.detach(); } catch (e) { console.warn('[marquee] detach old instance failed', e); } activeHandle = null; activeBox = null; }
    box.dataset.mq = '1';
    hooks = hooks || {};

    var on = false, moved = false;
    var sx = 0, sy = 0, cx = 0, cy = 0;
    var anchorEl = null;
    var anchorRect = null;
    var startWasOn = false;
    var target = true;
    var started = false;
    var raf = 0, scrollAcc = 0;
    var items = null;
    var sc = null, scRect = null;
    var base = null;
    var final = null;

    function isOn(el) { return !!(hooks.isOn && hooks.isOn(el)); }

    function apply(el, to) {
      if (!el) return;
      if (final.get(el) === to) return;
      if (!base.has(el)) base.set(el, isOn(el));
      final.set(el, to);
      if (hooks.set) hooks.set(el, to);
    }

    function itemAt(px, py) {
      var el = document.elementFromPoint(px, py);
      if (!el || !el.closest) return null;
      var item = el.closest(itemSel);
      return item && box.contains(item) ? item : null;
    }

    function nearestItem(x, y, maxDist) {
      var best = null, bd = maxDist * maxDist;
      for (var i = 0; i < items.length; i++) {
        var r = items[i].getBoundingClientRect();
        if (!r.width || !r.height) continue;
        var dx = r.left + r.width / 2 - x;
        var dy = r.top + r.height / 2 - y;
        var d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = items[i]; }
      }
      return best;
    }

    function rectOf(el) { return el.getBoundingClientRect(); }

    function rectsIntersect(a, b) {
      return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
    }

    function cursorRect() {
      return {
        left: Math.min(anchorRect.left, cx),
        top: Math.min(anchorRect.top, cy),
        right: Math.max(anchorRect.right, cx),
        bottom: Math.max(anchorRect.bottom, cy),
      };
    }

    /* 矩形碰到卡片即处理；矩形外保持不动 */
    function markRect(rect) {
      for (var i = 0; i < items.length; i++) {
        var r = items[i].getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (rectsIntersect(r, rect)) apply(items[i], target);
      }
    }

    function step() {
      if (!on || !moved) return;
      if (!started) {
        var it0 = itemAt(cx, cy);
        if (!it0) return;
        anchorEl = it0;
        anchorRect = rectOf(it0);
        startWasOn = isOn(it0);
        target = true;              // 空白起笔：选中
        started = true;
      }
      markRect(cursorRect());
    }

    function autoFrame() {
      raf = 0;
      if (!on || !moved || !sc || !scRect) return;
      var dy = 0;
      if (cx >= scRect.left && cx <= scRect.right) {
        if (cy < scRect.top + EDGE) {
          var r = (scRect.top + EDGE - cy) / EDGE;
          dy = -Math.max(MINV, Math.min(MAXV, r * MAXV));
        } else if (cy > scRect.bottom - EDGE) {
          var r2 = (cy - (scRect.bottom - EDGE)) / EDGE;
          dy = Math.max(MINV, Math.min(MAXV, r2 * MAXV));
        }
      }
      if (dy) {
        var before = sc.scrollTop;
        sc.scrollTop += dy;
        if (sc.scrollTop !== before) {
          scrollAcc += Math.abs(dy);
          if (scrollAcc >= SCROLL_STEP) { scrollAcc = 0; step(); }
        }
      }
      raf = requestAnimationFrame(autoFrame);
    }

    function onDown(ev) {
      if (ev.button !== 0) return;
      var t = ev.target;
      if (!t || !t.closest) return;
      if (document.querySelector('.rtfly.open, .catpanel.open, .ctxmenu.show, .csel-pop.on')) return;
      if (t.closest('input,button,a,select,textarea')) return;
      var lab = t.closest('label');
      if (lab) {
        var lb = lab.getBoundingClientRect();
        if (lb.width < 48 && lb.height < 48) return;
      }
      // 合法起笔点：阻止浏览器原生选字/拖拽文本打断框选（交互控件已在上方放行）
      if (ev.preventDefault) ev.preventDefault();

      items = box.querySelectorAll(itemSel);
      sx = cx = ev.clientX;
      sy = cy = ev.clientY;

      var card = t.closest(itemSel);
      if (card && !box.contains(card)) card = null;
      anchorEl = card || nearestItem(sx, sy, 260);
      startWasOn = anchorEl ? isOn(anchorEl) : false;
      target = card ? !startWasOn : true;
      anchorRect = null;
      on = true; moved = false; started = false;
      base = new Map(); final = new Map();
      sc = findScroller(box);
      scRect = (sc === document.scrollingElement || sc === document.documentElement || sc === document.body)
        ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
        : sc.getBoundingClientRect();
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onUp, true);
      /* 这里**不改**任何选择：单击仍走 click 委托 */
    }

    function onMove(ev) {
      if (!on) return;
      cx = ev.clientX; cy = ev.clientY;
      ev.preventDefault();
      if (!moved) {
        if (Math.abs(cx - sx) < THRESH && Math.abs(cy - sy) < THRESH) return;
        moved = true;
        document.body.classList.add('marquee-drag');
        if (hooks.onStart) hooks.onStart();
        if (!started && anchorEl) {
          anchorRect = rectOf(anchorEl);
          started = true;
        }
        if (!raf) raf = requestAnimationFrame(autoFrame);
      }
      step();
    }

    function onUp() {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      if (!on) return;
      if (raf) { cancelAnimationFrame(raf); raf = 0; scrollAcc = 0; }
      if (moved) step();
      on = false;
      document.body.classList.remove('marquee-drag');
      if (!moved) {
        base = null; final = null; items = null;
        anchorEl = null; anchorRect = null; sc = null; scRect = null;
        return;
      }
      var list = [];
      final.forEach(function (to, el) {
        if (to !== base.get(el)) list.push({ el: el, on: to });
      });
      base = null; final = null; items = null;
      anchorEl = null; anchorRect = null; sc = null; scRect = null;
      if (hooks.commit) hooks.commit(list);
      var swallow = function (e) { e.stopPropagation(); e.preventDefault(); };
      document.addEventListener('click', swallow, true);
      setTimeout(function () { document.removeEventListener('click', swallow, true); }, 0);
    }

    function onDragStart(ev) {
      var t = ev.target;
      if (t && t.closest && t.closest('input,textarea,[contenteditable="true"]')) return;
      if (ev.preventDefault) ev.preventDefault();
    }

    function abort() { if (on) onUp(); }
    function onHidden() { if (document.hidden) abort(); }

    box.addEventListener('mousedown', onDown);
    box.addEventListener('dragstart', onDragStart);
    window.addEventListener('blur', abort);
    document.addEventListener('visibilitychange', onHidden);
    var handle = {
      detach: function () {
        box.removeEventListener('mousedown', onDown);
        box.removeEventListener('dragstart', onDragStart);
        window.removeEventListener('blur', abort);
        document.removeEventListener('visibilitychange', onHidden);
        if (raf) { cancelAnimationFrame(raf); raf = 0; scrollAcc = 0; }
        if (on) {
          window.removeEventListener('mousemove', onMove, true);
          window.removeEventListener('mouseup', onUp, true);
          document.body.classList.remove('marquee-drag');
          on = false; moved = false;
        }
        base = null; final = null; items = null;
        anchorEl = null; anchorRect = null; sc = null; scRect = null;
        delete box.dataset.mq;
        if (activeHandle === handle) { activeHandle = null; activeBox = null; }
      }
    };
    activeHandle = handle;
    activeBox = box;
    return handle;
  }

  return { attach: attach };
})();