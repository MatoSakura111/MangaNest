/** 播放停靠态（.pd-split）左边缘可抽拉抽屉共享交互。
 *
 *  详情页（.modal.anidetail.dl-c）与搜索页（.modal.anifinder）共用同一套实现：
 *  - 右侧 22px 握把区（.pd-peek-handle）在收起与展开两态均可点击或拖动切换；
 *  - 纯 GPU translate3d + rAF 合并实时跟手，未达阈值自然回弹并同步播放器矩形；
 *  - 支持水平触控板/滚轮左滑收起。 */
window.MHPEEK = (function () {
  /* 与 14b-detail-d.css 的收起态留白/露出宽度/展开间隙同源；改 CSS 时同步改这里。 */
  var PEEK_PAD = 24, PEEK_EXPOSED = 12, PEEK_GAP = 24;
  /* 每次进入详情/播放时的左页默认态（pdPeekDefault）；用户点/拖握把或右上按钮时持久化。 */
  var defaultOn = true, defaultTouched = false;

  function isNarrow() {
    try { return !!(window.matchMedia && window.matchMedia('(max-width:1024px)').matches); }
    catch (e) { return false; }
  }
  function syncSw(on) {
    var sw = document.getElementById && document.getElementById('pdPeekSw');
    if (sw && sw.checked !== on) sw.checked = on;
  }
  function emitDefault(on) {
    defaultOn = !!on;
    syncSw(defaultOn);
    try {
      if (document.dispatchEvent && typeof CustomEvent === 'function') {
        document.dispatchEvent(new CustomEvent('mh-pd-peek', { detail: { on: defaultOn } }));
      }
    } catch (e) { /* 事件通知失败不影响切换 */ }
  }
  function persistDefault(on) {
    defaultTouched = true;
    emitDefault(on);
    var body = { pdPeekDefault: defaultOn };
    try {
      var p = null;
      if (typeof post === 'function') p = post('/api/config', body);
      else if (typeof window.post === 'function') p = window.post('/api/config', body);
      else if (typeof api === 'function') p = api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (p && typeof p.catch === 'function') p.catch(function (e) {
        if (window.console && console.warn) console.warn('[anime-peek] 保存 pdPeekDefault 失败：', e);
      });
    } catch (e) { /* 配置保存失败不阻塞收起/展开 */ }
  }
  if (document && document.addEventListener) {
    document.addEventListener('mh-pd-peek', function (ev) {
      defaultOn = !(ev && ev.detail && ev.detail.on === false);
    });
  }
  if (window.MHCFG && MHCFG.get) {
    MHCFG.get().then(function (r) {
      if (defaultTouched) return;
      var c = (r && r.config) || {};
      defaultOn = c.pdPeekDefault !== false;
      syncSw(defaultOn);
    }).catch(function () { });
  }

  /** 同步头部「收起/展开」键的 title/aria（收起态显示「展开左页」，反之「收起左页」）。 */
  function syncTog(wrap) {
    var btn = wrap && wrap.querySelector && wrap.querySelector('[data-a="peektog"]');
    if (!btn) return;
    var peek = wrap.classList.contains('pd-peek');
    var label = peek ? '展开左页' : '收起左页';
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  /** 头部「收起/展开」键：切换宿主 pd-peek 并同步视频窗矩形。 */
  function toggle(wrap) {
    if (!wrap || !wrap.classList.contains('pd-split') || wrap.classList.contains('pd-full')) return;
    var on = !wrap.classList.contains('pd-peek');
    wrap.classList.toggle('pd-peek', on);
    var handle = wrap.querySelector('.pd-peek-handle');
    if (handle) handle.title = on ? '点击或向右拉展开' : '点击或向左划收起';
    syncTog(wrap);
    persistDefault(on);
    if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
  }

  function attach(wrap) {
    var cardBox = wrap && wrap.querySelector && wrap.querySelector('.modalbox');
    if (!cardBox) return null;
    var handle = document.createElement('div');
    handle.className = 'pd-peek-handle';
    handle.setAttribute('aria-hidden', 'true');
    handle.title = '点击或向右拉展开';
    cardBox.appendChild(handle);

    function setInnerOpacity(v) {
      var kids = cardBox.children;
      for (var i = 0; i < kids.length; i++) {
        if (kids[i] !== handle) kids[i].style.opacity = v;
      }
    }

    function setPeek(on) {
      if (!wrap.classList.contains('pd-split')) return;
      var want = !!on;
      var cur = wrap.classList.contains('pd-peek');
      if (want === cur) return;
      wrap.classList.toggle('pd-peek', want);
      handle.title = want ? '点击或向右拉展开' : '点击或向左划收起';
      syncTog(wrap);
      persistDefault(want);
      if (window.MHPLAYER && MHPLAYER.relayout) MHPLAYER.relayout();
      else if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
    }

    var drag = null;
    var dragRaf = 0;
    var dragPendingX = 0;
    var suppressClickUntil = 0;

    function paintDragFrame() {
      dragRaf = 0;
      if (!drag || !drag.active) return;
      var x = Math.max(drag.minX, Math.min(drag.maxX, drag.startX + dragPendingX));
      var span = Math.max(1, drag.maxX - drag.minX);
      drag.p = (x - drag.minX) / span;
      cardBox.style.transform = 'translate3d(' + x.toFixed(1) + 'px,0,0)';
      setInnerOpacity(String(Math.min(1, Math.max(0, drag.p * 1.25))));
      if (!isNarrow()) {
        var padL = PEEK_PAD + drag.p * (drag.cardW + PEEK_GAP - PEEK_PAD);
        wrap.style.paddingLeft = padL.toFixed(1) + 'px';
      }
      if (window.MHPLAYER && MHPLAYER.watchLayout) MHPLAYER.watchLayout();
    }

    cardBox.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      if (!wrap.classList.contains('pd-split') || wrap.classList.contains('pd-full')) return;
      var isPeek = wrap.classList.contains('pd-peek');
      var onHandle = !!(ev.target && (ev.target === handle || handle.contains(ev.target)));
      if (!isPeek && !onHandle && ev.target && ev.target.closest
          && ev.target.closest('input,textarea,select,a')) return;
      if (isPeek || onHandle) ev.preventDefault();
      var cardW = cardBox.offsetWidth || 380;
      var minX = -cardW + PEEK_EXPOSED;
      var maxX = 10;
      drag = {
        id: ev.pointerId, x0: ev.clientX, y0: ev.clientY, t0: Date.now(),
        dx: 0, active: false, isPeek: isPeek, onHandle: onHandle || isPeek,
        cardW: cardW, minX: minX, maxX: maxX, startX: isPeek ? minX : maxX, p: isPeek ? 0 : 1
      };
    });

    function onPeekMove(ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var dx = ev.clientX - drag.x0;
      var dy = ev.clientY - drag.y0;
      if (!drag.active) {
        if (Math.abs(dx) < 10) return;
        if (!drag.onHandle && Math.abs(dx) <= Math.abs(dy) * 1.25) { drag = null; return; }
        if (!drag.isPeek && dx > 0) return;
        if (drag.isPeek && dx < 0) return;
        drag.active = true;
        cardBox.classList.add('pd-dragging');
        wrap.classList.add('pd-snap');
      }
      drag.dx = dx;
      dragPendingX = dx;
      if (!dragRaf) dragRaf = requestAnimationFrame(paintDragFrame);
    }

    function onPeekUp(ev) {
      if (!drag || (ev && ev.pointerId !== undefined && ev.pointerId !== drag.id)) return;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      var d = drag;
      drag = null;
      if (d.active) {
        suppressClickUntil = Date.now() + 180;
        cardBox.classList.remove('pd-dragging');
        wrap.classList.remove('pd-snap');
        cardBox.style.transform = '';
        wrap.style.paddingLeft = '';
        setInnerOpacity('');
        var dt = Math.max(1, Date.now() - d.t0);
        var vx = d.dx / dt;
        var changed = false;
        if (d.isPeek) {
          if (d.p >= 0.30 || vx > 0.35) { setPeek(false); changed = true; }
        } else {
          if (d.p <= 0.70 || vx < -0.35) { setPeek(true); changed = true; }
        }
        if (!changed && window.MHPLAYER && MHPLAYER.relayout) MHPLAYER.relayout();
      }
    }

    window.addEventListener('pointermove', onPeekMove);
    window.addEventListener('pointerup', onPeekUp);
    window.addEventListener('pointercancel', onPeekUp);

    handle.addEventListener('click', function (ev) {
      ev.stopPropagation();
      ev.preventDefault();
      if (Date.now() < suppressClickUntil) return;
      if (!wrap.classList.contains('pd-split') || wrap.classList.contains('pd-full')) return;
      setPeek(!wrap.classList.contains('pd-peek'));
    });

    wrap.addEventListener('click', function (ev) {
      if (Date.now() < suppressClickUntil) {
        ev.stopPropagation();
        ev.preventDefault();
      }
    }, true);

    cardBox.addEventListener('click', function (ev) {
      if (Date.now() < suppressClickUntil) {
        ev.stopPropagation();
        ev.preventDefault();
        return;
      }
      if (wrap.classList.contains('pd-split') && wrap.classList.contains('pd-peek')
          && !wrap.classList.contains('pd-full')) {
        ev.stopPropagation();
        ev.preventDefault();
        setPeek(false);
      }
    }, true);

    var wheelSum = 0, wheelAt = 0;
    cardBox.addEventListener('wheel', function (ev) {
      if (!wrap.classList.contains('pd-split') || wrap.classList.contains('pd-peek')
          || wrap.classList.contains('pd-full')) return;
      if (Math.abs(ev.deltaX) <= Math.abs(ev.deltaY) * 1.5 || ev.deltaX <= 0) return;
      var now = Date.now();
      if (now - wheelAt > 260) wheelSum = 0;
      wheelAt = now;
      wheelSum += ev.deltaX;
      if (wheelSum >= 80) {
        wheelSum = 0;
        ev.preventDefault();
        setPeek(true);
      }
    }, { passive: false });

    return function unbind() {
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      window.removeEventListener('pointermove', onPeekMove);
      window.removeEventListener('pointerup', onPeekUp);
      window.removeEventListener('pointercancel', onPeekUp);
    };
  }

  return { attach: attach, toggle: toggle, syncTog: syncTog, defaultPeek: function () { return defaultOn; } };
})();
