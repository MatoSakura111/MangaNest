/* ============================================================================
   MemOpt · 前端内存卫生共享模块
   ----------------------------------------------------------------------------
   职责：
     1. 渲染后新挂载的无限动画（骨架 shimmer / 转圈等）补登记给 anim-governor，
        离屏与隐藏页暂停，避免后台空转刷帧；
     2. 让 #railResume / #aniResume 横滑轨封面接入 LIBTHUMB 的统一离屏释放观察
        （切走标签/滚出视口摘 src 释放位图，回来按观察恢复）。
   只挂轻量事件与容器 MutationObserver，不持有 DOM / 大对象强引用。
   ============================================================================ */
(function () {
  'use strict';
  if (window.MemOpt && window.MemOpt.__memoptReady) return;
  window.MemOpt = window.MemOpt || {};
  var MO = window.MemOpt;

  var govTimer = 0;
  var railTimer = 0;
  var railsBound = false;

  function refreshGovernor() {
    govTimer = 0;
    try {
      if (window.MHAnimGovernor && typeof window.MHAnimGovernor.refresh === 'function') {
        window.MHAnimGovernor.refresh();
      }
    } catch (e) { }
  }

  function scheduleGovernor() {
    if (govTimer) return;
    govTimer = setTimeout(refreshGovernor, 200);
  }

  function wireRails() {
    railTimer = 0;
    try {
      var LT = window.LIBTHUMB;
      if (!LT || typeof LT.wireRelease !== 'function') return;
      var a = document.getElementById('railResume');
      var b = document.getElementById('aniResume');
      if (a) LT.wireRelease(a);
      if (b) LT.wireRelease(b);
    } catch (e) { }
  }

  function scheduleRails() {
    if (railTimer) return;
    railTimer = setTimeout(wireRails, 120);
  }

  function bindRails() {
    if (railsBound) return;
    railsBound = true;
    if (typeof MutationObserver === 'function') {
      var mo = new MutationObserver(function () { scheduleRails(); });
      var a = document.getElementById('railResume');
      var b = document.getElementById('aniResume');
      if (a) mo.observe(a, { childList: true, subtree: true });
      if (b) mo.observe(b, { childList: true, subtree: true });
      MO._railObserver = mo;
    }
    scheduleRails();
  }

  MO.__memoptReady = true;
  MO.refreshAnimGovernor = scheduleGovernor;
  MO.wireResumeRails = scheduleRails;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      bindRails();
      scheduleGovernor();
    }, { once: true });
  } else {
    bindRails();
    scheduleGovernor();
  }

  /* 新动画启动时补登记（骨架/转圈常由渲染动态创建，初次 scan 看不到） */
  document.addEventListener('animationstart', scheduleGovernor, true);
  document.addEventListener('visibilitychange', scheduleGovernor);
  window.addEventListener('mh:tabchange', function () {
    scheduleGovernor();
    scheduleRails();
  });
  window.addEventListener('mh:librender', function () {
    scheduleGovernor();
    scheduleRails();
  });
})();
