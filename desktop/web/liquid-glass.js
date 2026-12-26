/* 契约：液态玻璃微交互——滑块轨道填充 --p、书架卡片追光坐标 --mx/--my、
   书架弹性重排 FLIP。零轮询、单 rAF 合并写样式、尊重 hidden 与 reduced-motion；
   仅暴露 window.MHLiquidGlass.refresh，不改选择器、不新增定时器与全局变量。 */
(function () {
  'use strict';

  var FLIP_CTRL = '#viewSw button[data-view], #rtSort button[data-sort], #libMoreBtn, '
    + '.anmrow[data-a], #libStoreBtn, #libCloudTab, #reloadLib, #railTags button[data-only]';
  var FLIP_TTL = 400;
  var FLIP_MAX = 36;
  var SNAP_MAX = 40;

  function reduced() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /* ---------------- 1) 滑块轨道填充 --p ---------------- */
  var lastPct = new WeakMap();

  function paintRange(el) {
    if (!el || !el.matches || !el.matches('input[type=range]')) return;
    var min = Number(el.min || 0);
    var max = Number(el.max || 100);
    var val = Number(el.value || 0);
    var pct = max > min
      ? Math.max(0, Math.min(100, (val - min) / (max - min) * 100))
      : 0;
    if (lastPct.get(el) === pct) return;
    lastPct.set(el, pct);
    el.style.setProperty('--p', pct.toFixed(2) + '%');
  }

  function paintAllRanges(root) {
    var r = root || document;
    if (!r.querySelectorAll) return;
    var list = r.querySelectorAll('input[type=range]');
    for (var i = 0; i < list.length; i++) paintRange(list[i]);
  }

  document.addEventListener('input', function (e) {
    paintRange(e.target);
  }, { capture: true, passive: true });

  /* ---------------- 2) 卡片追光坐标 --mx / --my ---------------- */
  var ptrCard = null;
  var ptrX = 0;
  var ptrY = 0;
  var ptrRaf = 0;

  function flushPointer() {
    ptrRaf = 0;
    var card = ptrCard;
    if (!card || !card.isConnected) return;
    if (document.hidden || reduced()) return;
    var r = card.getBoundingClientRect();
    if (!r.width || !r.height) return;
    var x = ptrX - r.left;
    var y = ptrY - r.top;
    card.style.setProperty('--mx', x.toFixed(1) + 'px');
    card.style.setProperty('--my', y.toFixed(1) + 'px');
  }

  function onMove(e) {
    if (e.pointerType === 'touch' || document.hidden) return;
    var t = e.target;
    var card = t && t.closest ? t.closest('.thumbcell') : null;
    if (!card) return;
    ptrCard = card;
    ptrX = e.clientX;
    ptrY = e.clientY;
    if (!ptrRaf) ptrRaf = requestAnimationFrame(flushPointer);
  }

  document.addEventListener('pointermove', onMove, { passive: true });

  /* ---------------- 3) 书架弹性重排 FLIP ---------------- */
  var pendingBefore = null;
  var flipBefore = null;
  var flipRaf = 0;

  function libGrid() {
    return document.querySelector('#libContent .thumbgrid')
      || document.getElementById('libContent');
  }

  function visibleCell(el) {
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return null;
    return r;
  }

  function snapshot() {
    if (reduced()) return null;
    var grid = libGrid();
    if (!grid) return null;
    var cells = grid.querySelectorAll('.thumbcell');
    var map = new Map();
    for (var i = 0; i < cells.length && map.size < SNAP_MAX; i++) {
      var el = cells[i];
      var id = el.getAttribute('data-id');
      if (!id) continue;
      var r = visibleCell(el);
      if (!r) continue;
      map.set(id, { left: r.left, top: r.top });
    }
    return map.size ? map : null;
  }

  function playFlip(before) {
    if (!before || !before.size) return;
    if (document.hidden || reduced()) return;
    var grid = libGrid();
    if (!grid) return;
    var cells = grid.querySelectorAll('.thumbcell');
    var played = 0;
    for (var i = 0; i < cells.length && played < FLIP_MAX; i++) {
      var el = cells[i];
      var id = el.getAttribute('data-id');
      if (!id) continue;
      var old = before.get(id);
      if (!old) continue;
      var r = visibleCell(el);
      if (!r) continue;
      var dx = old.left - r.left;
      var dy = old.top - r.top;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
      if (!el.animate) break;
      try {
        el.animate([
          { transform: 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px)' },
          { transform: 'translate(0px, 0px)' }
        ], {
          duration: 560,
          easing: 'cubic-bezier(.22, 1.22, .36, 1)',
          fill: 'none'
        });
        played++;
      } catch (err) { }
    }
  }

  function scheduleFlip(before) {
    if (!before) return;
    flipBefore = before;
    if (flipRaf) return;
    flipRaf = requestAnimationFrame(function () {
      flipRaf = requestAnimationFrame(function () {
        flipRaf = 0;
        var b = flipBefore;
        flipBefore = null;
        pendingBefore = null;
        if (b) playFlip(b);
      });
    });
  }

  function onClickCapture(e) {
    if (document.hidden || reduced()) return;
    var t = e.target;
    if (!t || !t.closest) return;
    if (!t.closest(FLIP_CTRL)) return;
    var before = snapshot();
    if (!before) return;
    pendingBefore = { map: before, at: Date.now() };
    scheduleFlip(before);
  }

  document.addEventListener('click', onClickCapture, true);

  /* 切换导航页签 / 设置分段后，60ms 补刷一次可见面板里的 range */
  var tabTimer = 0;

  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    if (!t.closest('.rail [data-tab], .ws-tab')) return;
    if (tabTimer) clearTimeout(tabTimer);
    tabTimer = setTimeout(function () {
      tabTimer = 0;
      paintAllRanges(document);
    }, 60);
  }, true);

  /* ---------------- 4) DOM 变化合并处理 ---------------- */
  var moRaf = 0;
  var freshRanges = [];

  function flushNewRanges() {
    moRaf = 0;
    var list = freshRanges;
    freshRanges = [];
    for (var i = 0; i < list.length; i++) paintRange(list[i]);
  }

  function collectRanges(node, out) {
    if (!node || node.nodeType !== 1) return;
    if (node.matches && node.matches('input[type=range]')) out.push(node);
    if (node.querySelectorAll) {
      var found = node.querySelectorAll('input[type=range]');
      for (var i = 0; i < found.length; i++) out.push(found[i]);
    }
  }

  function countCells(node) {
    if (!node || node.nodeType !== 1) return 0;
    var n = 0;
    if (node.classList && node.classList.contains('thumbcell')) n++;
    if (node.querySelectorAll) n += node.querySelectorAll('.thumbcell').length;
    return n;
  }

  function targetInLib(node) {
    var el = node && node.nodeType === 1 ? node : (node && node.parentElement);
    return !!(el && el.closest && el.closest('#libContent'));
  }

  function onMutations(muts) {
    var added = 0;
    var removed = 0;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type !== 'childList') continue;
      var inLib = targetInLib(m.target);
      var j, n;
      for (j = 0; j < m.addedNodes.length; j++) {
        n = m.addedNodes[j];
        if (n.nodeType !== 1) continue;
        collectRanges(n, freshRanges);
        if (inLib) added += countCells(n);
      }
      if (inLib) {
        for (j = 0; j < m.removedNodes.length; j++) {
          n = m.removedNodes[j];
          if (n.nodeType !== 1) continue;
          removed += countCells(n);
        }
      }
    }
    if (freshRanges.length && !moRaf) moRaf = requestAnimationFrame(flushNewRanges);
    if (pendingBefore && (added >= 4 || removed >= 4)
        && Date.now() - pendingBefore.at <= FLIP_TTL) {
      var b = pendingBefore.map;
      pendingBefore = null;
      scheduleFlip(b);
    }
  }

  /* ---------------- 5) 启动 ---------------- */
  var started = false;

  function init() {
    if (started) return;
    started = true;
    paintAllRanges(document);
    if (document.body && window.MutationObserver) {
      try {
        new MutationObserver(onMutations).observe(document.body, {
          childList: true,
          subtree: true
        });
      } catch (err) { }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('load', function () { paintAllRanges(document); });

  window.MHLiquidGlass = {
    refresh: function () { paintAllRanges(document); }
  };
})();
