/** 在线下载子模块：download-ui.js — 下载状态栏投影、取消请求、自动追新状态文案与书架刷新。 */
window.MHONLINE_DL_UI = function (O, D) {
  'use strict';

  /* 跨子模块依赖：由入口在全部子模块挂到 D 后统一接线（见 download.js）。 */
  var RUN, resumePendingDownload;

  /* ---------------- 状态栏后台进度投影（关弹层不中断、不新造悬浮球） ---------------- */
  function ensureStatusBarNodes() {
    if (typeof document === 'undefined' || !document.getElementById) return null;
    var bar = document.getElementById('statusBar');
    if (!bar) return null;
    var host = bar.querySelector('.statusbar-in') || bar;
    var box = document.getElementById('onlineDlStatus');
    if (!box) {
      box = document.createElement('span');
      box.id = 'onlineDlStatus';
      box.style.display = 'none';
      var cont = document.createElement('button');
      cont.type = 'button';
      cont.id = 'onlineDlStatusContinue';
      cont.className = 'ghost small';
      cont.textContent = '继续下载';
      cont.style.display = 'none';
      cont.onclick = function () { resumePendingDownload(); };
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'onlineDlStatusCancel';
      btn.className = 'ghost small';
      btn.textContent = '取消';
      btn.style.display = 'none';
      btn.onclick = function () { requestCancel(); };
      host.appendChild(box);
      host.appendChild(cont);
      host.appendChild(btn);
    }
    return box;
  }

  function setStatusBar(text, canCancel, canContinue) {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var box = ensureStatusBarNodes();
    var btn = document.getElementById('onlineDlStatusCancel');
    var cont = document.getElementById('onlineDlStatusContinue');
    if (box) {
      box.textContent = text || '';
      box.style.display = text ? 'inline' : 'none';
    }
    if (cont) cont.style.display = canContinue ? 'inline-flex' : 'none';
    if (btn) {
      btn.style.display = canCancel ? 'inline-flex' : 'none';
      if (!canCancel) btn.textContent = '取消';
    }
  }

  function requestCancel() {
    if (RUN.cancelToken) RUN.cancelToken.cancelled = true;
    if (RUN.token) RUN.token.cancelled = true;
    var btn = (typeof document !== 'undefined' && document.getElementById) ? document.getElementById('onlineDlStatusCancel') : null;
    if (btn) btn.textContent = '正在取消…';
  }

  function setAutoStatus(text) {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var el = document.getElementById('onAutoStat');
    if (el) el.textContent = text || '';
  }

  async function refreshShelf() {
    try {
      if (typeof window.loadLibrary === 'function') await window.loadLibrary(true);
      else if (typeof window.refreshLibrary === 'function') await window.refreshLibrary(true);
    } catch (e) { }
  }

  function refreshShelfUI() {
    try {
      if (typeof window !== 'undefined' && window.SETVIEW && typeof window.SETVIEW.refreshAll === 'function') {
        window.SETVIEW.refreshAll();
        return;
      }
    } catch (e) { }
    try {
      if (typeof window !== 'undefined' && typeof window.renderLibrary === 'function') window.renderLibrary();
    } catch (e) { }
  }

  function joinPath(dir, name) {
    var d = String(dir || '');
    var sep = d.indexOf('\\') >= 0 ? '\\' : '/';
    return d.replace(/[\\/]+$/, '') + sep + name;
  }

  return {
    ensureStatusBarNodes: ensureStatusBarNodes,
    joinPath: joinPath,
    refreshShelf: refreshShelf,
    refreshShelfUI: refreshShelfUI,
    requestCancel: requestCancel,
    setAutoStatus: setAutoStatus,
    setStatusBar: setStatusBar,
    _wire: function () {
      RUN = D.RUN; resumePendingDownload = D.resumePendingDownload;
    },
  };
};
