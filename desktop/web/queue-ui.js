/* 下载与队列一级页面控制器：状态筛选、摘要统计与页内轮询。
   独立主标签 tab-dl（body.dataset.tab === 'dl'），不进 PAGES/MHESC 子页栈。 */
'use strict';

(function () {
  if (typeof document === 'undefined' || !document.getElementById) return;

  var $ = function (id) { return document.getElementById(id); };
  var FILTERS = ['all', 'live', 'done', 'error'];
  var curFilter = 'all';
  var timer = 0, statusInflight = false, lastStatusAt = 0, dlApi = null;

  function isOpen() {
    return !!(document.body && document.body.dataset && document.body.dataset.tab === 'dl');
  }

  function hasQueueTimer() {
    try { return (typeof queueTimer !== 'undefined' && queueTimer) || !!window.queueTimer; } catch (e) { return !!window.queueTimer; }
  }

  function syncFilterUi() {
    var root = $('tab-dl') || document;
    var btns = root.querySelectorAll ? root.querySelectorAll('[data-dlf]') : [];
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-dlf') === curFilter;
      btns[i].classList.toggle('on', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var segEl = $('dlFilter');
    if (segEl && window.SEG && typeof window.SEG.sync === 'function') {
      try { window.SEG.sync(segEl); } catch (e) { }
    }
  }

  function setFilter(f) {
    if (FILTERS.indexOf(f) < 0) f = 'all';
    curFilter = f;
    syncFilterUi();
    if (dlApi) dlApi.render();
    if (typeof window.redrawQueueNow === 'function') window.redrawQueueNow();
  }

  function onSummary(s) {
    var set = function (id, v) {
      var el = $(id), txt = String(v);
      if (el && el.textContent !== txt) el.textContent = txt;
    };
    set('dlStatLive', s.live || 0);
    set('dlStatDone', s.done || 0);
    set('dlStatError', s.error || 0);
    var parts = [];
    if (s.live) parts.push(s.live + ' 项进行中');
    if (s.error) parts.push(s.error + ' 项失败');
    if (s.done) parts.push(s.done + ' 项已完成');
    var txt = parts.length ? parts.join(' · ') : '暂无进行中的任务';
    var sumEl = $('dlSummary');
    if (sumEl && sumEl.textContent !== txt) sumEl.textContent = txt;
  }

  function refreshStatus(force) {
    if (statusInflight || typeof window.api !== 'function') return;
    var now = Date.now();
    if (!force && now - lastStatusAt < 1100) return;
    lastStatusAt = now;
    statusInflight = true;
    window.api('/api/status').then(function (st) {
      statusInflight = false;
      var d = st && st.download;
      if (d) {
        var m = window.MHDL || (window.MHDL = {});
        m.running = !!d.running;
        m.items = d.items || [];
        m.message = d.message || m.message || '';
        if (d.dest) m.dest = d.dest;
      }
      if (dlApi) dlApi.render();
    }).catch(function () { statusInflight = false; });
  }

  function kickRemote(force) {
    if (document.hidden) return;
    if (window.ANIDL && typeof window.ANIDL.poll === 'function') {
      if (force) window.ANIDL._at = 0;
      try { window.ANIDL.poll(); } catch (e) { }
    }
    refreshStatus(force);
    if (force && typeof window.pollQueue === 'function') {
      try { window.pollQueue(); } catch (e) { }
    }
  }

  function tick() {
    if (document.hidden || !isOpen()) return false;
    if (dlApi) dlApi.render();
    kickRemote(false);
    if (!hasQueueTimer() && typeof window.pollQueue === 'function') {
      try { window.pollQueue(); } catch (e) { }
    }
    return true;
  }

  function loop() {
    if (!tick() && timer) { clearInterval(timer); timer = 0; }
  }

  function ensureTick() {
    if (document.hidden) return;
    if (tick() && !timer) timer = setInterval(loop, 1000);
  }

  window.MHDLPAGE = {
    open: function (opts) { if (typeof window.gotoTab === 'function') window.gotoTab('dl', opts || { animate: true }); },
    isOpen: isOpen,
    filter: function () { return curFilter; },
    setFilter: setFilter,
    refresh: function () { kickRemote(true); ensureTick(); if (dlApi) dlApi.render(); },
    ensureTick: ensureTick
  };

  var tabRoot = $('tab-dl');
  if (tabRoot && tabRoot.addEventListener) {
    tabRoot.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-dlf]') : null;
      if (b) setFilter(b.getAttribute('data-dlf') || 'all');
    });
  }

  window.addEventListener('mh:tabchange', function () {
    if (isOpen()) { syncFilterUi(); kickRemote(true); ensureTick(); }
    else if (timer) { clearInterval(timer); timer = 0; }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) ensureTick();
  });
  window.addEventListener('mh:queueactive', ensureTick);

  if (typeof window.MHQ_DOWNLOADS === 'function') {
    var C = {
      $: $,
      root: tabRoot || document,
      getFilter: function () { return curFilter; },
      onSummary: onSummary,
      ensureTick: ensureTick
    };
    dlApi = window.MHQ_DOWNLOADS(C);
  }
  syncFilterUi();
  ensureTick();
})();
