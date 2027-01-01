/* 下载与队列一级页面控制器：状态筛选、摘要统计与页内轮询。
   独立主标签 tab-dl（body.dataset.tab === 'dl'），不进 PAGES/MHESC 子页栈。 */
'use strict';

(function () {
  if (typeof document === 'undefined' || !document.getElementById) return;

  var FILTERS = ['all', 'live', 'done', 'error'];
  var curFilter = 'all';
  var errorCount = 0;
  var timer = 0, statusInflight = false, lastStatusAt = 0, dlApi = null;

  function isOpen() {
    return !!(document.body && document.body.dataset && document.body.dataset.tab === 'dl');
  }

  function hasQueueTimer() {
    try { return (typeof queueTimer !== 'undefined' && queueTimer) || !!window.queueTimer; } catch (e) { return !!window.queueTimer; }
  }

  function syncFilterUi() {
    var root = window.get('tab-dl') || document;
    var btns = root.querySelectorAll ? root.querySelectorAll('[data-dlf]') : [];
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute('data-dlf') === curFilter;
      btns[i].classList.toggle('on', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var segEl = window.get('dlFilter');
    if (segEl && window.SEG && typeof window.SEG.sync === 'function') {
      try { window.SEG.sync(segEl); } catch (e) { }
    }
  }

  function errorStatBtn() {
    var root = window.get('tab-dl') || document;
    if (!root || typeof root.querySelector !== 'function') return null;
    try { return root.querySelector('.dlh-stats [data-dlf="error"]'); } catch (e) { return null; }
  }

  function syncRetryUi() {
    var btn = errorStatBtn();
    if (!btn) return;
    var canRetry = errorCount > 0;
    if (btn.classList && typeof btn.classList.toggle === 'function') {
      btn.classList.toggle('has-retry', canRetry);
    }
    if (canRetry) {
      if (typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-label', '重试失败文件');
        btn.setAttribute('title', '重试失败文件');
      }
    } else if (typeof btn.removeAttribute === 'function') {
      btn.removeAttribute('aria-label');
      btn.removeAttribute('title');
    }
  }

  function isErrorStat(btn) {
    return !!(btn && btn.classList && typeof btn.classList.contains === 'function'
      && btn.classList.contains('dlh-stat')
      && typeof btn.getAttribute === 'function'
      && btn.getAttribute('data-dlf') === 'error');
  }

  function triggerRetry() {
    if (typeof window.retryMissing === 'function') {
      try { return window.retryMissing(); } catch (e) { /* 回退下一入口 */ }
    }
    if (typeof window.retryFailedInQueue === 'function') {
      try { return window.retryFailedInQueue(); } catch (e) { /* 回退提示 */ }
    }
    if (typeof window.toast === 'function') window.toast('重试失败：没有可用的重试入口', 3600, true);
    return null;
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
      var el = window.get(id), txt = String(v);
      if (el && el.textContent !== txt) el.textContent = txt;
    };
    set('dlStatLive', s.live || 0);
    set('dlStatDone', s.done || 0);
    set('dlStatError', s.error || 0);
    errorCount = Math.max(0, Number(s.error) || 0);
    syncRetryUi();
    var parts = [];
    if (s.live) parts.push(s.live + ' 项进行中');
    if (s.error) parts.push(s.error + ' 项失败');
    if (s.done) parts.push(s.done + ' 项已完成');
    var txt = parts.length ? parts.join(' · ') : '暂无进行中的任务';
    var sumEl = window.get('dlSummary');
    if (sumEl && sumEl.textContent !== txt) sumEl.textContent = txt;
  }

  function refreshStatus(force) {
    if (statusInflight || typeof window.api !== 'function') return;
    var now = Date.now();
    if (!force && now - lastStatusAt < 1100) return;
    lastStatusAt = now;
    statusInflight = true;
    var m = window.MHDL || (window.MHDL = {});
    m.__loading = true;
    window.api('/api/status').then(function (st) {
      statusInflight = false;
      m.__loading = false;
      m.__failed = false;
      m.__error = '';
      var d = st && st.download;
      if (d) {
        m.running = !!d.running;
        m.items = d.items || [];
        m.message = d.message || m.message || '';
        if (d.dest) m.dest = d.dest;
      }
      if (dlApi) dlApi.render();
    }).catch(function (e) {
      statusInflight = false;
      m.__loading = false;
      m.__failed = true;
      m.__error = (e && e.message) || String(e || '连接失败');
      if (dlApi) dlApi.render();
    });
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

  var tabRoot = window.get('tab-dl');
  if (tabRoot && tabRoot.addEventListener) {
    tabRoot.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('[data-dlf]') : null;
      if (!b) return;
      if (isErrorStat(b) && errorCount > 0) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        triggerRetry();
        return;
      }
      setFilter(b.getAttribute('data-dlf') || 'all');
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
      $: window.get,
      root: tabRoot || document,
      getFilter: function () { return curFilter; },
      onSummary: onSummary,
      ensureTick: ensureTick
    };
    dlApi = window.MHQ_DOWNLOADS(C);
  }
  syncFilterUi();
  syncRetryUi();
  ensureTick();
})();
