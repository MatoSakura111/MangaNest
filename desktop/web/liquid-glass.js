/* 契约：液态玻璃微交互——滑块轨道填充 --p / --p-num、
   书架重排 FLIP。零轮询、单 rAF 合并写样式、尊重 hidden 与 reduced-motion；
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
    var ratio = max > min
      ? Math.max(0, Math.min(1, (val - min) / (max - min)))
      : 0;
    var pct = ratio * 100;
    var numStr = ratio.toFixed(4);
    if (lastPct.get(el) === ratio && el.style.getPropertyValue('--p-num') === numStr) return;
    lastPct.set(el, ratio);
    el.style.setProperty('--p', pct.toFixed(2) + '%');
    el.style.setProperty('--p-num', numStr);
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

  /* ---------------- 2) 书架重排 FLIP ---------------- */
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
          duration: 200,
          easing: 'cubic-bezier(.2, .8, .2, 1)',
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

  /* ---------------- 4) DOM 变化合并处理（窄范围观察） ---------------- */
  var moRaf = 0;
  var freshRanges = [];
  var libRoot = null;
  var libObs = null;
  var rangeObs = null;
  var rangeRoots = [];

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

  function containsNode(root, node) {
    if (!root || !node) return false;
    if (root === node) return true;
    return !!(root.contains && root.contains(node));
  }

  function observeRangeRoot(node) {
    if (!node || node.nodeType !== 1 || !rangeObs || node === document.body) return;
    for (var i = 0; i < rangeRoots.length; i++) {
      if (rangeRoots[i] === node) return;
    }
    rangeRoots.push(node);
    try { rangeObs.observe(node, { childList: true, subtree: true }); } catch (e) { }
  }

  /* #libContent 单独观察，只做书架 FLIP 的单元格计数。 */
  function onLibMutations(muts) {
    if (document.hidden || !libRoot) return;
    var added = 0;
    var removed = 0;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type !== 'childList') continue;
      if (!containsNode(libRoot, m.target)) continue;
      var j, n;
      for (j = 0; j < m.addedNodes.length; j++) {
        n = m.addedNodes[j];
        if (n.nodeType !== 1) continue;
        added += countCells(n);
      }
      for (j = 0; j < m.removedNodes.length; j++) {
        n = m.removedNodes[j];
        if (n.nodeType !== 1) continue;
        removed += countCells(n);
      }
    }
    if (pendingBefore && (added >= 4 || removed >= 4)
        && Date.now() - pendingBefore.at <= FLIP_TTL) {
      var b = pendingBefore.map;
      pendingBefore = null;
      scheduleFlip(b);
    }
  }

  /* range 只在挂载容器与新挂到 body 的面板/弹层子树里找。 */
  function onRangeMutations(muts) {
    if (!muts || !rangeObs) return;
    var hidden = !!document.hidden;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type !== 'childList') continue;
      var topLevel = m.target === document.body;
      if (!topLevel) {
        var inRoot = false;
        for (var r = 0; r < rangeRoots.length; r++) {
          if (containsNode(rangeRoots[r], m.target)) { inRoot = true; break; }
        }
        if (!inRoot) continue;
      }
      var j, n;
      for (j = 0; j < m.addedNodes.length; j++) {
        n = m.addedNodes[j];
        if (n.nodeType !== 1) continue;
        if (topLevel) observeRangeRoot(n);
        if (!hidden) collectRanges(n, freshRanges);
      }
    }
    if (!hidden && freshRanges.length && !moRaf) moRaf = requestAnimationFrame(flushNewRanges);
  }

  /* ---------------- 5) 启动 ---------------- */
  var started = false;

  function init() {
    if (started) return;
    started = true;
    paintAllRanges(document);
    if (!document.body || !window.MutationObserver) return;
    try {
      libRoot = document.getElementById('libContent');
      libObs = new MutationObserver(onLibMutations);
      if (libRoot) libObs.observe(libRoot, { childList: true, subtree: true });
      rangeObs = new MutationObserver(onRangeMutations);
      /* body 只盯直系子节点：动态面板/弹层/播放器壳挂上来后再窄观察其子树。 */
      rangeObs.observe(document.body, { childList: true, subtree: false });
      /* 静态 range 实际挂载容器：外观滑块 / 设置 / 调色弹窗。 */
      var ids = ['tab-look', 'tab-set', 'colorBox'];
      for (var i = 0; i < ids.length; i++) {
        observeRangeRoot(document.getElementById(ids[i]));
      }
    } catch (err) { }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.addEventListener('load', function () { paintAllRanges(document); });

  /* Ranges inserted while the window was hidden were skipped by onMutations. */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) paintAllRanges(document);
  });

  window.MHLiquidGlass = {
    refresh: function () { paintAllRanges(document); }
  };
})();
