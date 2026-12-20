/**
 * Unified Settings Interaction (shared by Desktop & Web).
 *
 * `#tab-set` layout is statically baked into `index.html`; this script only
 * binds sub-tab switching, fold state, and desktop/web reset actions.
 * `<select>` dropdowns are handled solely by `ui-select.js` (`window.CSELECT`).
 */
(function (root) {
  'use strict';

  function byId(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function buildSettingsRedesign() {
    var tabSet = byId('tab-set');
    if (!tabSet || tabSet.dataset.wsBound === '1') return;
    tabSet.dataset.wsBound = '1';

    var nav = tabSet.querySelector('.ws-nav');
    var tabBtns = Array.prototype.slice.call(tabSet.querySelectorAll('.ws-tab[data-ws-tab]'));
    var panes = Array.prototype.slice.call(tabSet.querySelectorAll('.ws-pane[data-ws-pane]'));

    var aniScanNow = byId('wsAniScanNow');
    if (aniScanNow) {
      aniScanNow.onclick = async function () {
        aniScanNow.disabled = true;
        try {
          await root.post('/api/anime/scan', { why: '设置页重扫' });
          if (typeof root.ANI_RELOAD === 'function') await root.ANI_RELOAD();
          if (typeof root.toast === 'function') root.toast('动画库已重新扫描');
        } catch (e) {
          if (typeof root.toast === 'function') root.toast('扫描失败：' + ((e && e.message) || e), 4500);
        } finally {
          aniScanNow.disabled = false;
        }
      };
    }

    var reauthBtn = byId('mhReauthBtn');
    if (reauthBtn) {
      reauthBtn.onclick = async function () {
        if (!root.MHWEB || !root.MHWEB.vfs) return;
        reauthBtn.disabled = true;
        try {
          var n = await root.MHWEB.vfs.reauthorizeAll();
          if (typeof root.toast === 'function') {
            root.toast(n > 0 ? ('已恢复 ' + n + ' 个本地目录授权') : '当前没有待恢复授权的目录');
          }
          if (n > 0 && typeof root.loadLibrary === 'function') root.loadLibrary(true);
        } finally {
          reauthBtn.disabled = false;
        }
      };
    }

    var isWeb = !!(document.body && document.body.classList.contains('mh-web')) || typeof window.MHWEB === 'object';
    var webResetBtn = byId('webResetBtn');
    var resetTitle = byId('wsResetTitle');
    var resetDesc = byId('wsResetDesc');
    if (isWeb) {
      if (resetTitle) resetTitle.textContent = '初始化网页数据';
      if (resetDesc) resetDesc.textContent = '彻底清空本机浏览器配置、目录授权、进度与离线缓存，恢复首次访问状态';
    } else if (webResetBtn && !webResetBtn.__mhDesktopResetBound) {
      webResetBtn.textContent = '初始化';
      webResetBtn.__mhDesktopResetBound = true;
      webResetBtn.onclick = async function () {
        var msg = '确定初始化？\n\n将清空前端本地缓存与界面状态并重新加载。';
        var ok = typeof window.appConfirm === 'function' ? await window.appConfirm(msg) : true;
        if (!ok) return;
        webResetBtn.disabled = true;
        webResetBtn.textContent = '正在初始化…';
        try { localStorage.clear(); } catch (e) { }
        try { sessionStorage.clear(); } catch (e) { }
        try {
          if (typeof caches !== 'undefined' && caches.keys) {
            var ks = await caches.keys();
            await Promise.all(ks.map(function (k) { return caches.delete(k).catch(function () { }); }));
          }
        } catch (e) { }
        location.reload();
      };
    }

    var loadedMaint = false;
    var loadedBackup = false;
    var loadedRemote = false;
    var loadedAnime = false;
    var dataHealthRefresh = byId('dataHealthRefresh');
    var lastWsTab = '';
    var wsOrder = tabBtns.map(function (b) { return b.getAttribute('data-ws-tab'); });
    function activateTab(key) {
      var prevTab = lastWsTab;
      lastWsTab = key;
      tabBtns.forEach(function (b) {
        var on = b.getAttribute('data-ws-tab') === key;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      var shownPane = null;
      panes.forEach(function (p) {
        var on = p.getAttribute('data-ws-pane') === key;
        p.classList.toggle('on', on);
        p.hidden = !on;
        if (on) shownPane = p;
      });
      try { if (nav && root.SEG && root.SEG.sync) root.SEG.sync(nav); } catch (e) { }
      /* 面板与滑块同向：向右切页签内容从右侧轻入，向左反之；首次激活不播。 */
      if (shownPane && prevTab && prevTab !== key && root.ANIM && root.ANIM.paneIn) {
        var a = wsOrder.indexOf(prevTab), b2 = wsOrder.indexOf(key);
        root.ANIM.paneIn(shownPane, { axis: 'x', dir: b2 >= a ? 1 : -1, dist: 10, ms: 180, from: .25 });
      }
      if (key === 'anime' && !loadedAnime) {
        loadedAnime = true;
        try { if (root.MHANIME_SETTINGS && root.MHANIME_SETTINGS.load) root.MHANIME_SETTINGS.load(); } catch (e) { }
      }
      if (key === 'remote' && !loadedRemote) {
        loadedRemote = true;
        try { if (typeof root.MH_PAINT_WEBDAV === 'function') root.MH_PAINT_WEBDAV(); } catch (e) { }
      }
      if (key === 'maint' && !loadedMaint) {
        loadedMaint = true;
        try { if (root.MHCACHE && root.MHCACHE.reload) root.MHCACHE.reload(); } catch (e) { }
      }
      if (key === 'backup' && !loadedBackup) {
        loadedBackup = true;
        try { if (dataHealthRefresh && typeof dataHealthRefresh.onclick === 'function') dataHealthRefresh.onclick(); } catch (e) { }
      }
    }

    tabBtns.forEach(function (b) {
      b.onclick = function () { activateTab(b.getAttribute('data-ws-tab')); };
    });

    try {
      var obs = new MutationObserver(function () {
        if (tabSet.classList.contains('active') && nav && root.SEG && root.SEG.sync) {
          root.SEG.sync(nav);
        }
      });
      obs.observe(tabSet, { attributes: true, attributeFilter: ['class'] });
    } catch (e) { }
  }

  root.MHSET_REDESIGN = buildSettingsRedesign;
  if (root.MHWEB) root.MHWEB.buildSettingsRedesign = buildSettingsRedesign;
})(typeof globalThis !== 'undefined' ? globalThis : window);
