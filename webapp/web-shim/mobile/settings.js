/**
 * MangaNest Web Mobile — 2-Level Settings (`#tab-set`) Drill-Down,
 * Auto-Save, Collapsible Rows, Mobile Copy Polish, and Library Empty States.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  var SET_CAT_META = {
    general: { sub: '本地目录、启动页与阅读偏好', icon: 'sliders', group: 1 },
    anime: { sub: '番剧目录、播放设置与自动连播', icon: 'play', group: 1 },
    remote: { sub: 'WebDAV / Alist 远程书库挂载', icon: 'cloud', group: 1 },
    cloud: { sub: '云端图床、通道与上传并发', icon: 'folder', group: 1 },
    backup: { sub: '手动导出/导入或 WebDAV 同步（需点同步，不会自动）', icon: 'archive', group: 2 },
    maint: { sub: '缓存清理、连接自检与重置', icon: 'wrench', group: 2 },
  };

  function ensureSetNav() {
    var state = M.state;
    var tabSet = document.getElementById('tab-set');
    if (!tabSet) return null;
    if (state.setNavEl && state.setNavEl.isConnected) return state.setNavEl;
    var nav = document.createElement('div');
    nav.id = 'mhSetNav';
    nav.className = 'mh-nav-stack';
    var stack = tabSet.querySelector('.setstack');
    if (stack) stack.insertBefore(nav, stack.firstChild);
    else tabSet.insertBefore(nav, tabSet.firstChild);
    state.setNavEl = nav;
    return nav;
  }

  function getRecycleCount() {
    var numEl = document.getElementById('railRecycleN');
    return numEl ? (parseInt(numEl.textContent, 10) || 0) : 0;
  }

  function syncSettingsDrilldown() {
    var state = M.state;
    var tabSet = document.getElementById('tab-set');
    if (!tabSet) return;
    var wsShell = tabSet.querySelector('.ws-shell');

    if (!M.isMobileNow()) {
      tabSet.removeAttribute('data-mh-level');
      if (state.setNavEl) state.setNavEl.hidden = true;
      if (wsShell) wsShell.removeAttribute('data-mh-set-hidden');
      return;
    }

    var sub = state.setSub;
    tabSet.setAttribute('data-mh-level', sub ? '2' : '1');
    var nav = ensureSetNav();

    if (!sub) {
      if (wsShell) wsShell.setAttribute('data-mh-set-hidden', '1');
      if (nav) {
        nav.hidden = false;
        var setTabs = tabSet.querySelectorAll('.ws-nav .ws-tab');
        var rcCount = getRecycleCount();
        var visibleTabKeys = [];
        for (var vi = 0; vi < setTabs.length; vi += 1) {
          var vb = setTabs[vi];
          if (vb.hidden || vb.classList.contains('mh-desktop-only')) continue;
          visibleTabKeys.push((vb.getAttribute('data-ws-tab') || ('tab' + vi)) + ':' + vb.textContent.trim());
        }
        var setNavKey = visibleTabKeys.join(',') + '|rc:' + rcCount;
        if (state.setNavKey === setNavKey && nav.children.length > 0) return;
        state.setNavKey = setNavKey;
        nav.textContent = '';

        var g1 = document.createElement('div');
        g1.className = 'mh-nav-group';
        var g2 = document.createElement('div');
        g2.className = 'mh-nav-group';

        for (var i = 0; i < setTabs.length; i += 1) {
          var tBtn = setTabs[i];
          if (tBtn.hidden || tBtn.classList.contains('mh-desktop-only')) continue;
          var key = tBtn.getAttribute('data-ws-tab') || tBtn.dataset.tab || ('tab' + i);
          var label = tBtn.textContent.trim();
          var meta = SET_CAT_META[key] || { sub: '点击查看详细配置', icon: 'sliders', group: 1 };
          var row = (function (origBtn, k, lbl, m) {
            return M.makeNavRow({
              icon: M.icon(m.icon),
              title: lbl,
              sub: m.sub,
              onClick: function () {
                origBtn.click();
                state.setSub = k;
                state.setSubLabel = lbl;
                syncSettingsDrilldown();
                enhanceMobileSettingsRows();
                var wsP = document.querySelector('#tab-set .ws-pane.on') || wsShell;
                if (wsP && window.ANIM && ANIM.paneIn) ANIM.paneIn(wsP, { axis: 'x', dir: 1, dist: 14, ms: 190, from: .25 });
                if (M.enhanceMobileSliders) M.enhanceMobileSliders();
                if (M.syncTopBar) M.syncTopBar();
                if (M.syncCapsuleBar) M.syncCapsuleBar();
                if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
                M.scrollMainTop();
              },
            });
          })(tBtn, key, label, meta);

          if (meta.group === 2) g2.appendChild(row);
          else g1.appendChild(row);
        }

        g2.appendChild(M.makeNavRow({
          icon: M.icon('trash'),
          title: '回收站',
          sub: rcCount > 0 ? ('已移出 ' + rcCount + ' 项，可随时放回或彻底删除') : '查看已移出库的漫画与番剧',
          badge: rcCount > 0 ? (rcCount > 99 ? '99+' : String(rcCount)) : '',
          badgeAlert: rcCount > 0,
          onClick: function () {
            if (typeof root.gotoTab === 'function') root.gotoTab('recycle');
            else {
              var rBtn = document.querySelector('.rail button[data-tab="recycle"]');
              if (rBtn) rBtn.click();
            }
            if (M.scheduleSync) M.scheduleSync();
          },
        }));

        if (g1.children.length) {
          var l1 = document.createElement('div');
          l1.className = 'mh-nav-sec';
          l1.textContent = '偏好与书库';
          nav.appendChild(l1);
          nav.appendChild(g1);
        }
        if (g2.children.length) {
          var l2 = document.createElement('div');
          l2.className = 'mh-nav-sec';
          l2.textContent = '数据与维护';
          nav.appendChild(l2);
          nav.appendChild(g2);
        }
      }
    } else {
      if (nav) nav.hidden = true;
      if (wsShell) wsShell.setAttribute('data-mh-set-hidden', '0');
    }
  }

  /**
   * Pure predicate for mobile settings auto-save (unit-tested).
   * Single source of truth is `#saveBar.show` / `MHSET_DIRTY().config`, never `!saveCfg.disabled`.
   */
  function shouldTriggerSettingsAutoSave(opts) {
    opts = opts || {};
    if (!opts.isMobile) return false;
    if (opts.autoSaving) return false;
    if (opts.saveBtnDisabled) return false;
    return !!(opts.saveBarShown || opts.configDirty);
  }

  /* saveConfig 失败时桌面 saveConfig 已自带 toast，这里不重复提示；autoSaving 由 done() 复位。 */
  function onAutoSaveError() {}

  function triggerMobileSettingsAutoSave(allowChannels) {
    var state = M.state;
    if (!M.isMobileNow() || state.autoSaving) return;
    var saveBar = document.getElementById('saveBar');
    var saveCfg = document.getElementById('saveCfg');
    var dirty = (typeof root.MHSET_DIRTY === 'function') ? root.MHSET_DIRTY() : null;
    var needCfg = shouldTriggerSettingsAutoSave({
      isMobile: M.isMobileNow(),
      autoSaving: state.autoSaving,
      saveBtnDisabled: !!(saveCfg && saveCfg.disabled),
      saveBarShown: !!(saveBar && saveBar.classList.contains('show')),
      configDirty: !!(dirty && dirty.config),
    });

    var done = function () { state.autoSaving = false; if (M.scheduleSync) M.scheduleSync(); };
    if (needCfg && typeof root.saveConfig === 'function') {
      state.autoSaving = true;
      try {
        Promise.resolve(root.saveConfig()).then(done, function (err) { done(); onAutoSaveError(err); });
      } catch (e) { done(); onAutoSaveError(e); }
      return;
    }

    if (allowChannels && dirty && dirty.channels && typeof root.chanSaveChannels === 'function') {
      var chanBtn = document.getElementById('chanSave');
      if (chanBtn && chanBtn.disabled) return;
      var keyInputs = document.querySelectorAll('#chanList .chanrow .chanhead input[type=text]');
      for (var i = 0; i < keyInputs.length; i += 1) {
        if (!String(keyInputs[i].value || '').trim()) return;
      }
      state.autoSaving = true;
      try {
        Promise.resolve(root.chanSaveChannels()).then(done, done);
      } catch (e) { done(); }
    }
  }

  function bindMobileSettingsAutoSave() {
    var state = M.state;
    var tabSet = document.getElementById('tab-set');
    if (!tabSet || tabSet.__mhAutoSaveBound) return;
    tabSet.__mhAutoSaveBound = true;

    function isTextControl(el) {
      if (!el || !el.tagName) return false;
      var tag = el.tagName.toUpperCase();
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        var t = (el.type || 'text').toLowerCase();
        return t === 'text' || t === 'password' || t === 'number' || t === 'url' || t === 'search';
      }
      return false;
    }

    function scheduleAutoSave(delayMs, allowChannels) {
      if (allowChannels) state.setAutoSaveChan = true;
      if (state.setAutoSaveTimer) {
        clearTimeout(state.setAutoSaveTimer);
        state.setAutoSaveTimer = 0;
      }
      state.setAutoSaveTimer = setTimeout(function () {
        state.setAutoSaveTimer = 0;
        var withChan = !!state.setAutoSaveChan;
        state.setAutoSaveChan = false;
        triggerMobileSettingsAutoSave(withChan);
      }, delayMs);
    }

    tabSet.addEventListener('change', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (!t || !t.closest) return;
      if (t.closest('#dtWdList') || t.id === 'dtWdName' || t.id === 'dtWdUrl' || t.id === 'dtWdUser' || t.id === 'dtWdPass' || t.id === 'dtWdKind') return;
      scheduleAutoSave(90, !!t.closest('#chanList, #chanRules'));
    }, true);

    tabSet.addEventListener('input', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (!isTextControl(t)) return;
      if (t.closest('#dtWdList') || t.id === 'dtWdName' || t.id === 'dtWdUrl' || t.id === 'dtWdUser' || t.id === 'dtWdPass') return;
      scheduleAutoSave(650, false);
    }, true);

    tabSet.addEventListener('focusout', function (ev) {
      if (!M.isMobileNow()) return;
      var t = ev.target;
      if (!isTextControl(t)) return;
      if (t.closest && (t.closest('#dtWdList') || t.id === 'dtWdName' || t.id === 'dtWdUrl' || t.id === 'dtWdUser' || t.id === 'dtWdPass' || t.id === 'dtWdKind')) return;
      scheduleAutoSave(120, !!t.closest('#chanList, #chanRules'));
    }, true);
  }

  function summarizeSettingRow(row) {
    var ctl = row.querySelector(':scope > .ws-row-ctl');
    if (!ctl) return '';
    var sel = ctl.querySelector('select');
    if (sel && sel.selectedOptions && sel.selectedOptions[0]) {
      return sel.selectedOptions[0].textContent.trim();
    }
    var valEl = ctl.querySelector('.val, .ws-slv');
    if (valEl && valEl.textContent.trim()) return valEl.textContent.trim();
    var inp = ctl.querySelector('input[type=text], input[type=password], input[type=number], input[type=url], input[type=search]');
    if (inp) {
      var v = (inp.value || '').trim();
      if (!v) return '未设置';
      return inp.type === 'password' ? '已填写' : v;
    }
    var hint = ctl.querySelector('.hint');
    if (hint && hint.textContent.trim()) return hint.textContent.trim();
    return '点击展开';
  }

  function enhanceMobileSettingsRows() {
    var tabSet = document.getElementById('tab-set');
    if (!tabSet) return;
    var rows = tabSet.querySelectorAll('.ws-group > .ws-row:not(.ws-row-block)');
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var ctl = row.querySelector(':scope > .ws-row-ctl');
      var info = row.querySelector(':scope > .ws-row-info');
      if (!ctl || !info) continue;

      var isSimpleToggle = !!ctl.querySelector(':scope > label.check:only-child');
      var isSingleBtn = !!ctl.querySelector(':scope > button:only-child');
      var isSliderBox = !!ctl.querySelector(':scope > .ws-slbox:only-child');
      var pathBox = ctl.querySelector(':scope > .ws-pathbox');
      var ops = ctl.querySelectorAll('button:not([hidden]), select:not([hidden]), input:not([type=hidden]):not([hidden])');
      var opCount = 0;
      for (var oi = 0; oi < ops.length; oi += 1) {
        if (pathBox && pathBox.contains(ops[oi])) continue;
        opCount += 1;
      }
      if (pathBox) opCount += 1;
      var isSimpleRow = isSimpleToggle || isSingleBtn || isSliderBox || opCount <= 1;

      if (!M.isMobileNow()) {
        row.classList.remove('mh-set-coll', 'mh-open', 'mh-set-inline');
        continue;
      }

      if (isSimpleRow) {
        row.classList.remove('mh-set-coll', 'mh-open');
        row.classList.add('mh-set-inline');
        row.removeAttribute('aria-expanded');
        if (isSimpleToggle && !row.__mhRowTapBound) {
          row.__mhRowTapBound = true;
          row.addEventListener('click', function (ev) {
            if (!M.isMobileNow()) return;
            var t = ev.target;
            if (!t || !t.closest || t.closest('.ws-row-ctl')) return;
            var box = row.querySelector(':scope > .ws-row-ctl > label.check input[type=checkbox]');
            if (box && !box.disabled) box.click();
          });
        }
        continue;
      }

      row.classList.add('mh-set-coll');
      row.classList.remove('mh-set-inline');
      var valSpan = info.querySelector(':scope > .mh-set-val');
      if (!valSpan) {
        valSpan = document.createElement('span');
        valSpan.className = 'mh-set-val';
        info.appendChild(valSpan);
      }
      var nextVal = summarizeSettingRow(row);
      if (valSpan.textContent !== nextVal) valSpan.textContent = nextVal;

      if (!row.__mhCollBound) {
        row.__mhCollBound = true;
        (function (r, inf, vs) {
          r.addEventListener('click', function (ev) {
            if (!M.isMobileNow()) return;
            var t = ev.target;
            if (t && t.closest && t.closest('.ws-row-ctl')) return;
            r.classList.toggle('mh-open');
            vs.textContent = summarizeSettingRow(r);
          });
          r.addEventListener('change', function () { if (M.isMobileNow()) vs.textContent = summarizeSettingRow(r); });
          r.addEventListener('input', function () { if (M.isMobileNow()) vs.textContent = summarizeSettingRow(r); });
        })(row, info, valSpan);
      }
    }
  }

  function polishMobileSettingsCopy() {
    if (typeof document === 'undefined') return;
    var mobile = M.isMobileNow();
    var map = [
      { id: 'mangaRoot', ph: '点右侧选择目录，或改用单文件导入 / WebDAV' },
      { id: 'animeRoot', ph: '点右侧选择目录，或直接在线追番' },
      { id: 'downloadRoot', ph: '浏览器端仅支持在线源与 WebDAV 播放' },
    ];
    for (var i = 0; i < map.length; i += 1) {
      var el = document.getElementById(map[i].id);
      if (!el) continue;
      if (mobile) {
        if (el.dataset.mhOrigPh === undefined) el.dataset.mhOrigPh = el.getAttribute('placeholder') || '';
        el.setAttribute('placeholder', map[i].ph);
      } else if (el.dataset.mhOrigPh !== undefined) {
        el.setAttribute('placeholder', el.dataset.mhOrigPh);
        delete el.dataset.mhOrigPh;
      }
    }
  }

  function setTextIfChanged(el, txt) {
    if (el && el.textContent !== txt) el.textContent = txt;
  }

  function polishMobileEmptyStates() {
    var drop = document.querySelector('#libContent .libdrop');
    if (!drop) return;
    var b = drop.querySelector('.re-drop b');
    var sp = drop.querySelector('.re-drop span');
    var btn = drop.querySelector('.dropact:not(#mhPickFilesBtn):not(#mhEmptyReauthBtn):not(#mhEmptyUnbindBtn)');
    var vfs = root.MHWEB && root.MHWEB.vfs;
    var hasPendingPerm = !!(vfs && vfs.needsPermRoots && vfs.needsPermRoots.size > 0);
    var supportsOpfs = !!(vfs && typeof vfs.supportsOPFS === 'function' && vfs.supportsOPFS());
    var supportsDir = !!(vfs && typeof vfs.supportsDirectoryPicker === 'function' && vfs.supportsDirectoryPicker());

    if (M.isMobileNow()) {
      if (b && !b.dataset.mhOrig) b.dataset.mhOrig = b.textContent;
      if (sp && !sp.dataset.mhOrig) sp.dataset.mhOrig = sp.textContent;
      if (btn && !btn.dataset.mhOrig) btn.dataset.mhOrig = btn.textContent;
      setTextIfChanged(b, hasPendingPerm ? '已保存本地目录待恢复' : '还没有本地漫画');
      setTextIfChanged(sp, hasPendingPerm
        ? '点下方按钮即可恢复读取，或直接导入单文件永久保存到本地'
        : (supportsOpfs
          ? '单文件导入支持永久保存（重进免授权），也可挂载 WebDAV 或切在线源'
          : '支持导入 ZIP / CBZ / RAR / CBR / PDF，或挂载 WebDAV / 在线源'));
      setTextIfChanged(btn, supportsDir ? '选择漫画文件夹' : '选择目录（本次会话）');
    } else {
      if (b && b.dataset.mhOrig) { setTextIfChanged(b, b.dataset.mhOrig); delete b.dataset.mhOrig; }
      if (sp && sp.dataset.mhOrig) { setTextIfChanged(sp, sp.dataset.mhOrig); delete sp.dataset.mhOrig; }
      if (btn && btn.dataset.mhOrig) { setTextIfChanged(btn, btn.dataset.mhOrig); delete btn.dataset.mhOrig; }
    }
    if (vfs) {
      var fbtn = drop.querySelector('#mhPickFilesBtn');
      if (!fbtn) {
        fbtn = document.createElement('button');
        fbtn.id = 'mhPickFilesBtn';
        fbtn.type = 'button';
        fbtn.className = 'dropact';
        fbtn.textContent = supportsOpfs
          ? '导入本地漫画 / 视频（永久保存免授权）'
          : '选择文件导入（.cbz / .zip / .pdf / 视频）';
        fbtn.onclick = async function () {
          var added = await vfs.pickLocalFiles({ persist: true });
          if (added && added.length) {
            if (typeof root.toast === 'function') {
              root.toast('已导入 ' + added.length + ' 个文件' + (supportsOpfs ? '（已持久保存，下次免授权）' : ''), 3200);
            }
            if (typeof root.loadLibrary === 'function') root.loadLibrary(true);
            if (root.MHANIME && typeof root.MHANIME.reload === 'function') root.MHANIME.reload();
          }
        };
        if (M.isMobileNow() && btn && btn.parentNode === drop) drop.insertBefore(fbtn, btn);
        else drop.appendChild(fbtn);
      }
      fbtn.classList.toggle('primary', M.isMobileNow());

      var reauthBtn = drop.querySelector('#mhEmptyReauthBtn');
      var unbindBtn = drop.querySelector('#mhEmptyUnbindBtn');
      if (hasPendingPerm && M.isMobileNow()) {
        if (!reauthBtn) {
          reauthBtn = document.createElement('button');
          reauthBtn.id = 'mhEmptyReauthBtn';
          reauthBtn.type = 'button';
          reauthBtn.className = 'dropact primary';
          reauthBtn.textContent = '恢复已保存目录授权';
          reauthBtn.onclick = async function () {
            reauthBtn.disabled = true;
            try {
              var n = await vfs.reauthorizeAll();
              if (n > 0) {
                if (typeof root.toast === 'function') root.toast('已恢复 ' + n + ' 个本地目录授权');
                if (typeof root.loadLibrary === 'function') root.loadLibrary(true);
              }
            } finally {
              reauthBtn.disabled = false;
            }
          };
          drop.insertBefore(reauthBtn, fbtn);
        }
        if (!unbindBtn) {
          unbindBtn = document.createElement('button');
          unbindBtn.id = 'mhEmptyUnbindBtn';
          unbindBtn.type = 'button';
          unbindBtn.className = 'dropact ghost';
          unbindBtn.textContent = '解除旧目录绑定';
          unbindBtn.onclick = async function () {
            var roots = Array.from(vfs.needsPermRoots);
            for (var ri = 0; ri < roots.length; ri += 1) await vfs.unbindMount(roots[ri]);
            if (typeof root.toast === 'function') root.toast('已解除旧目录绑定');
            if (typeof root.loadLibrary === 'function') root.loadLibrary(true);
          };
          drop.appendChild(unbindBtn);
        }
      } else {
        if (reauthBtn) reauthBtn.remove();
        if (unbindBtn) unbindBtn.remove();
      }

      if (!supportsDir && !drop.querySelector('#mhNoDirHint')) {
        var hint = document.createElement('p');
        hint.id = 'mhNoDirHint';
        hint.className = 'hint';
        hint.textContent = '当前浏览器不支持目录持久授权，推荐使用单文件导入、WebDAV 或在线源。';
        drop.appendChild(hint);
      }
    }
  }

  /**
   * Build a level-1 drilldown nav row (button.mh-nav-row).
   * opts: { icon, title, sub, badge, badgeAlert, danger, onClick }
   */
  function makeNavRow(opts) {
    opts = opts || {};
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'mh-nav-row' + (opts.danger ? ' danger' : '');

    if (opts.icon) {
      var ico = document.createElement('span');
      ico.className = 'mh-nav-ico';
      if (opts.icon.nodeType) ico.appendChild(opts.icon);
      row.appendChild(ico);
    }

    var body = document.createElement('span');
    body.className = 'mh-nav-body';
    var b = document.createElement('b');
    b.textContent = opts.title || '';
    body.appendChild(b);
    if (opts.sub) {
      var subEl = document.createElement('i');
      subEl.textContent = opts.sub;
      body.appendChild(subEl);
    }
    row.appendChild(body);

    if (opts.badge) {
      var badge = document.createElement('span');
      badge.className = 'mh-nav-badge' + (opts.badgeAlert ? ' alert' : '');
      badge.textContent = opts.badge;
      row.appendChild(badge);
    }

    var chev = null;
    try { chev = (M.icon ? M.icon('chevronRight') : null); } catch (e) { chev = null; }
    if (chev && chev.nodeType) {
      var ch = document.createElement('span');
      ch.className = 'mh-nav-chev';
      ch.appendChild(chev);
      row.appendChild(ch);
    }

    if (typeof opts.onClick === 'function') row.addEventListener('click', opts.onClick);
    return row;
  }

  M.makeNavRow = makeNavRow;
  M.SET_CAT_META = SET_CAT_META;
  M.syncSettingsDrilldown = syncSettingsDrilldown;
  M.shouldTriggerSettingsAutoSave = shouldTriggerSettingsAutoSave;
  M.bindMobileSettingsAutoSave = bindMobileSettingsAutoSave;
  M.enhanceMobileSettingsRows = enhanceMobileSettingsRows;
  M.polishMobileSettingsCopy = polishMobileSettingsCopy;
  M.polishMobileEmptyStates = polishMobileEmptyStates;
})(typeof globalThis !== 'undefined' ? globalThis : window);
