/**
 * MangaNest Web Mobile — Top App Bar (`#mhTopbar`), Contextual Floating Capsule (`#mhThumbBar`),
 * Library/Anime filter sheets, Resume carousel placement, Search polish, and Soft Keyboard docking.
 */
(function (root) {
  'use strict';

  var MHWEB = (root.MHWEB = root.MHWEB || {});
  var M = (MHWEB._m = MHWEB._m || {});

  function ensureTopBar() {
    var state = M.state;
    if (state.topbarEl) return state.topbarEl;
    if (typeof document === 'undefined' || !document.body) return null;

    var bar = document.createElement('header');
    bar.id = 'mhTopbar';
    bar.className = 'mh-topbar';

    var left = document.createElement('div');
    left.className = 'mh-top-l';

    var right = document.createElement('div');
    right.className = 'mh-top-r';

    bar.appendChild(left);
    bar.appendChild(right);
    document.body.appendChild(bar);
    state.topbarEl = bar;

    var mainEl = document.querySelector('main');
    if (mainEl && !mainEl.__mhTopScrollBound) {
      mainEl.__mhTopScrollBound = true;
      mainEl.addEventListener('scroll', function () {
        if (!M.isMobileNow() || !state.topbarEl) return;
        state.topbarEl.classList.toggle('is-scrolled', mainEl.scrollTop > 8);
      }, { passive: true });
    }
    return bar;
  }

  function makeTopBtn(ariaLabel, iconNode, onClick, opts) {
    opts = opts || {};
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-top-btn' + (opts.active ? ' active' : '') + (opts.dot ? ' has-dot' : '');
    btn.setAttribute('aria-label', ariaLabel);
    btn.title = ariaLabel;
    if (iconNode) btn.appendChild(iconNode);
    btn.addEventListener('click', onClick);
    return btn;
  }

  function makeTopTextBtn(label, onClick, opts) {
    opts = opts || {};
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-top-txt' + (opts.primary ? ' pri' : '');
    btn.textContent = label;
    if (opts.disabled) btn.disabled = true;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function makeTopBack(backLabel, titleText, onBack) {
    var frag = document.createDocumentFragment();
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-top-back';
    btn.setAttribute('aria-label', '返回' + (backLabel || ''));
    btn.appendChild(M.icon('arrowBack'));
    var sp = document.createElement('span');
    sp.textContent = backLabel || '返回';
    btn.appendChild(sp);
    btn.addEventListener('click', onBack);
    frag.appendChild(btn);

    if (titleText) {
      var h = document.createElement('h1');
      h.className = 'mh-top-sub-title';
      h.textContent = titleText;
      frag.appendChild(h);
    }
    return frag;
  }

  /* 顶栏弹出菜单（书库/动画排序/存储切换） 已拆到 chrome-sheets.js，经共享上下文 C 挂回。 */
  var C = { MHWEB: MHWEB, M: M, ensureTopBar: ensureTopBar, makeTopBtn: makeTopBtn, makeTopTextBtn: makeTopTextBtn,
      makeTopBack: makeTopBack, setLocalLibSearchValue: setLocalLibSearchValue,
      closeLibInlineSearch: closeLibInlineSearch, syncTopBar: syncTopBar, ensureCapsuleBar: ensureCapsuleBar,
      makeCapBtn: makeCapBtn, syncCapsuleBar: syncCapsuleBar, syncResumePlacement: syncResumePlacement,
      enhanceSearchInputs: enhanceSearchInputs, bindSoftKeyboardState: bindSoftKeyboardState, root: root };
  Object.assign(C, window.MHCHROME_SHEETS(C));
  var openStoreSwitch = C.openStoreSwitch, openLibMoreSheet = C.openLibMoreSheet,
      openAnimeSortSheet = C.openAnimeSortSheet;

  function setLocalLibSearchValue(val) {
    var rtSearch = document.getElementById('rtSearch');
    if (!rtSearch) return;
    if (rtSearch.value !== val) {
      rtSearch.value = val;
      rtSearch.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function setOnlineSearchValue(val, submit) {
    var q = document.getElementById('onQ');
    var onl = root.ONLINE;
    if (onl && onl.state) onl.state.q = val;
    if (q) {
      if (q.value !== val) {
        q.value = val;
        q.dispatchEvent(new Event('input', { bubbles: true }));
      }
      var clr = document.getElementById('onQClear');
      if (clr) clr.hidden = !val;
      if (submit) {
        q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
    }
  }

  function clearOnlineSearch() {
    var clr = document.getElementById('onQClear');
    var q = document.getElementById('onQ');
    if (clr) {
      clr.click();
    } else if (q) {
      setOnlineSearchValue('', false);
      q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    }
  }

  function closeLibInlineSearch(clearText) {
    var state = M.state;
    if (!state.libSearchOpen) return;
    var tabLib = document.getElementById('tab-lib');
    var onlineMode = !!(tabLib && tabLib.classList.contains('onlinemode'));
    state.libSearchOpen = false;
    if (clearText) {
      if (onlineMode) clearOnlineSearch();
      else setLocalLibSearchValue('');
    }
    state.topbarKey = '';
    syncTopBar();
    syncCapsuleBar();
    if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
  }

  function syncTopBar() {
    var state = M.state;
    if (!M.isMobileNow()) return;
    var bar = ensureTopBar();
    if (!bar) return;

    var left = bar.querySelector('.mh-top-l');
    var right = bar.querySelector('.mh-top-r');
    var tab = (document.body.getAttribute('data-tab') || 'lib').trim();
    var tabLib = document.getElementById('tab-lib');
    var onlineMode = tab === 'lib' && !!(tabLib && tabLib.classList.contains('onlinemode'));
    if (tab !== 'lib' || (state.lastLibOnlineMode !== undefined && state.lastLibOnlineMode !== onlineMode)) {
      state.libSearchOpen = false;
    }
    state.lastLibOnlineMode = onlineMode;

    document.body.classList.toggle('mh-subpage', M.isSubPageActive());
    if (M.isSubPageActive() && M.syncMobileHistoryStack) M.syncMobileHistoryStack();

    var storeBtn = document.getElementById('libStoreBtn');
    var storeName = document.getElementById('libStoreName');
    var storeLabel = (storeBtn && !storeBtn.hidden && storeName && storeName.textContent.trim())
      ? storeName.textContent.trim()
      : '漫画';
    var libCatBtn = document.getElementById('libCatBtn');
    var catActive = !!(libCatBtn && (libCatBtn.classList.contains('on') || libCatBtn.getAttribute('aria-expanded') === 'true'));
    var rtSearch = document.getElementById('rtSearch');
    var onQ = document.getElementById('onQ');
    var libSearchVal = rtSearch ? (rtSearch.value || '').trim() : '';
    var onSearchVal = onQ ? (onQ.value || '').trim() : ((root.ONLINE && root.ONLINE.state && root.ONLINE.state.q) ? String(root.ONLINE.state.q).trim() : '');
    var searchActive = tab === 'lib' && state.libSearchOpen;

    var onPickSrc = document.querySelector('#onPickSrc b');
    var onSrcLabel = onPickSrc ? onPickSrc.textContent.trim() : '在线漫画';

    var aniSumEl = document.getElementById('aniSum');
    var aniSumText = aniSumEl ? aniSumEl.textContent.trim().split('·')[0].trim() : '';
    var aniFiltered = !!document.querySelector('#aniFilterPop button.on');

    var rcCountEl = document.getElementById('rcCount');
    var rcCountText = rcCountEl ? rcCountEl.textContent.trim() : '';

    var lookMeta = M.LOOK_SUB_META || {};
    var lookSubTitle = lookMeta[state.lookSub] ? lookMeta[state.lookSub].title : '';

    // Keep rebuild key stable during inline search so typing/clearing never destroys the input or IME state.
    var key = searchActive
      ? ['search', onlineMode ? 'online' : 'local'].join('|')
      : [
          tab, onlineMode ? 1 : 0, 0,
          storeLabel, catActive ? 1 : 0, libSearchVal ? 1 : 0, onSearchVal ? 1 : 0,
          onSrcLabel, aniSumText, aniFiltered ? 1 : 0,
          state.lookSub, lookSubTitle, state.setSub, state.setSubLabel, rcCountText,
        ].join('|');

    if (state.topbarKey === key) {
      if (searchActive) {
        var curInp = bar.querySelector('.mh-top-sin');
        var curClr = bar.querySelector('.mh-top-sclr');
        var targetVal = onlineMode ? (onQ ? onQ.value : '') : (rtSearch ? rtSearch.value : '');
        if (curInp && document.activeElement !== curInp && curInp.value !== targetVal) {
          curInp.value = targetVal;
          if (curClr) curClr.hidden = !targetVal;
        }
      }
      return;
    }
    state.topbarKey = key;

    left.textContent = '';
    right.textContent = '';
    bar.classList.toggle('search-mode', searchActive);
    if (searchActive) bar.setAttribute('data-search-scope', onlineMode ? 'online' : 'local');
    else bar.removeAttribute('data-search-scope');

    if (searchActive) {
      var wrap = document.createElement('div');
      wrap.className = 'mh-top-sbox';
      wrap.appendChild(M.icon('search'));

      var inp = document.createElement('input');
      inp.type = 'search';
      inp.className = 'mh-top-sin';
      inp.placeholder = onlineMode ? '搜索漫画名或作者…' : '搜索书名、作者或标签…';
      inp.value = onlineMode
        ? (onQ ? onQ.value : ((root.ONLINE && root.ONLINE.state && root.ONLINE.state.q) || ''))
        : (rtSearch ? rtSearch.value : '');
      inp.setAttribute('enterkeyhint', 'search');
      inp.addEventListener('input', function () {
        if (onlineMode) setOnlineSearchValue(inp.value, false);
        else setLocalLibSearchValue(inp.value);
        clearBtn.hidden = !inp.value;
      });
      inp.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.isComposing) {
          if (onlineMode) {
            setOnlineSearchValue(inp.value, true);
            closeLibInlineSearch(false);
          } else {
            try { inp.blur(); } catch (e) { }
          }
        } else if (ev.key === 'Escape') {
          closeLibInlineSearch(false);
        }
      });

      var clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'mh-top-sclr';
      clearBtn.setAttribute('aria-label', '清空');
      clearBtn.hidden = !inp.value;
      clearBtn.appendChild(M.icon('close', 15));
      clearBtn.addEventListener('click', function () {
        inp.value = '';
        clearBtn.hidden = true;
        if (onlineMode) clearOnlineSearch();
        else setLocalLibSearchValue('');
        inp.focus();
      });

      wrap.appendChild(inp);
      wrap.insertBefore(clearBtn, inp);
      left.appendChild(wrap);
      right.appendChild(makeTopTextBtn('取消', function () { closeLibInlineSearch(true); }));

      setTimeout(function () {
        if (state.libSearchOpen) {
          try { inp.focus(); } catch (e) { }
        }
      }, 30);
      return;
    }

    if (tab === 'lib' && !onlineMode) {
      var sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'mh-top-switcher';
      sw.setAttribute('aria-label', '切换书库');
      sw.appendChild(M.icon('layers'));
      var swTxt = document.createElement('span');
      swTxt.textContent = storeLabel;
      sw.appendChild(swTxt);
      sw.appendChild(M.icon('chevronDown'));
      sw.addEventListener('click', openStoreSwitch);
      left.appendChild(sw);

      right.appendChild(makeTopBtn('筛选与更多', M.icon('filter'), openLibMoreSheet, { dot: catActive }));
      right.appendChild(makeTopBtn('搜索书库', M.icon('search'), function () {
        state.libSearchOpen = true;
        state.topbarKey = '';
        syncTopBar();
        if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
      }, { dot: !!libSearchVal }));
      return;
    }

    if (tab === 'lib' && onlineMode) {
      left.appendChild(makeTopBack('本地', '', function () {
        if (root.ONLINE && typeof root.ONLINE.leave === 'function') {
          root.ONLINE.leave();
        } else {
          var back = document.querySelector('#onlinePane .onbar .storetab');
          if (back) back.click();
        }
        if (M.scheduleSync) M.scheduleSync();
      }));
      var srcBtn = document.createElement('button');
      srcBtn.type = 'button';
      srcBtn.className = 'mh-top-switcher compact';
      var sSpan = document.createElement('span');
      sSpan.textContent = onSrcLabel;
      srcBtn.appendChild(sSpan);
      srcBtn.appendChild(M.icon('chevronDown'));
      srcBtn.addEventListener('click', function () { M.clickById('onPickSrc'); });
      left.appendChild(srcBtn);

      right.appendChild(makeTopBtn('刷新', M.icon('refresh'), function () { M.clickById('onReload'); }));
      right.appendChild(makeTopBtn('搜索在线漫画', M.icon('search'), function () {
        state.libSearchOpen = true;
        state.topbarKey = '';
        syncTopBar();
        if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
      }, { dot: !!onSearchVal }));
      return;
    }

    if (tab === 'anime') {
      var hAni = document.createElement('h1');
      hAni.className = 'mh-top-title';
      hAni.textContent = '动画';
      left.appendChild(hAni);
      if (aniSumText && aniSumText !== '读取中…') {
        var meta = document.createElement('span');
        meta.className = 'mh-top-count';
        meta.textContent = aniSumText;
        left.appendChild(meta);
      }
      right.appendChild(makeTopBtn('排序与更多', M.icon('sort'), openAnimeSortSheet, { dot: aniFiltered }));
      right.appendChild(makeTopBtn('搜索番剧与放送表', M.icon('search'), function () {
        M.clickById('aniFind');
      }));
      return;
    }

    if (tab === 'look') {
      if (state.lookSub) {
        left.appendChild(makeTopBack('外观', lookSubTitle, function () {
          state.lookSub = '';
          if (M.syncLookDrilldown) M.syncLookDrilldown();
          syncTopBar();
          if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
          M.scrollMainTop();
        }));
      } else {
        var hLook = document.createElement('h1');
        hLook.className = 'mh-top-title';
        hLook.textContent = '外观';
        left.appendChild(hLook);
      }
      return;
    }

    if (tab === 'set') {
      if (state.setSub) {
        left.appendChild(makeTopBack('设置', state.setSubLabel || '设置', function () {
          state.setSub = '';
          state.setSubLabel = '';
          if (M.syncSettingsDrilldown) M.syncSettingsDrilldown();
          syncTopBar();
          syncCapsuleBar();
          if (M.syncMobileHistoryStack) M.syncMobileHistoryStack();
          M.scrollMainTop();
        }));
      } else {
        var hSet = document.createElement('h1');
        hSet.className = 'mh-top-title';
        hSet.textContent = '设置';
        left.appendChild(hSet);
        right.appendChild(makeTopBtn('配置向导', M.icon('wizard'), function () {
          M.clickById('rerunWizard2');
        }));
      }
      return;
    }

    if (tab === 'recycle') {
      left.appendChild(makeTopBack('设置', '回收站', function () {
        state.setSub = '';
        state.setSubLabel = '';
        if (typeof root.gotoTab === 'function') root.gotoTab('set');
        else {
          var setBtn = document.querySelector('.rail button[data-tab="set"]');
          if (setBtn) setBtn.click();
        }
        if (M.scheduleSync) M.scheduleSync();
      }));
      right.appendChild(makeTopTextBtn('全选', function () {
        M.clickById('rcSelAll');
        if (M.scheduleSync) M.scheduleSync();
      }));
      right.appendChild(makeTopTextBtn('全部放回', function () {
        M.clickById('rcAll');
        if (M.scheduleSync) M.scheduleSync();
      }));
    }
  }

  function ensureCapsuleBar() {
    var state = M.state;
    if (state.capsuleEl) return state.capsuleEl;
    if (typeof document === 'undefined' || !document.body) return null;

    var bar = document.createElement('div');
    bar.id = 'mhThumbBar';
    bar.className = 'mh-thumbbar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', '快捷操作');
    bar.hidden = true;
    document.body.appendChild(bar);
    state.capsuleEl = bar;
    return bar;
  }

  function makeCapBtn(label, cls, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mh-cap-btn' + (cls ? (' ' + cls) : '');
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function openLibBatchSheet() {
    var dock = document.getElementById('libBatchActs');
    if (!dock) return;
    var sheet = M.ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    head.textContent = '';

    var count = (root.SEL && typeof root.SEL.size === 'number')
      ? root.SEL.size
      : (parseInt((document.getElementById('libSelCount') || {}).textContent, 10) || 0);

    var info = document.createElement('div');
    info.className = 'mh-csheet-info';
    var b = document.createElement('b');
    b.textContent = '已选 ' + count + ' 本 · 批量操作';
    info.appendChild(b);
    head.appendChild(info);

    var xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'ghost iconbtn mh-csheet-x';
    xBtn.setAttribute('aria-label', '返回');
    xBtn.appendChild(M.backIcon ? M.backIcon(20) : M.icon('arrowBack'));
    xBtn.addEventListener('click', M.closeCardSheet);
    head.appendChild(xBtn);

    body.textContent = '';

    var selAll = document.getElementById('libSelAll');
    var acts = dock.querySelectorAll('button');
    var grid = document.createElement('div');
    grid.className = 'mh-csheet-grid';
    var list = document.createElement('div');
    list.className = 'mh-csheet-list';

    if (selAll && !selAll.hidden) {
      grid.appendChild(M.makeQuickTile('全选 / 全不选', M.iconForName('', M.icon('checkSquare')), '', function () {
        selAll.click();
        if (M.scheduleSync) M.scheduleSync('capsule');
      }));
    }
    var upBtn = dock.querySelector('[data-libop="batchQueue"]');
    if (upBtn && !upBtn.hidden) {
      grid.appendChild(M.makeQuickTile('上传', M.iconForName('upload', M.icon('cloud')), upBtn.disabled ? '' : 'on', function () {
        upBtn.click();
        if (M.scheduleSync) M.scheduleSync('capsule');
      }, !!upBtn.disabled));
    }
    if (grid.children.length) body.appendChild(grid);

    for (var i = 0; i < acts.length; i += 1) {
      var orig = acts[i];
      if (!orig || orig.hidden || orig.id === 'libSelAll' || orig.id === 'libClearSel') continue;
      if (orig.getAttribute('data-libop') === 'batchQueue') continue;
      (function (btn) {
        var isDanger = btn.classList.contains('danger') || btn.getAttribute('data-libop') === 'batchDel';
        var row = document.createElement('button');
        row.type = 'button';
        row.className = 'mh-csheet-row' + (isDanger ? ' danger' : '');
        row.disabled = !!btn.disabled;
        var sp = document.createElement('span');
        sp.textContent = btn.textContent.replace(/[▾✕]/g, '').trim();
        row.appendChild(sp);
        row.addEventListener('click', function () {
          M.closeCardSheet();
          setTimeout(function () {
            btn.click();
            if (M.scheduleSync) M.scheduleSync('capsule');
          }, 30);
        });
        list.appendChild(row);
      })(orig);
    }
    if (list.children.length) body.appendChild(list);
    M.showCardSheet();
  }

  function syncCapsuleBar() {
    var state = M.state;
    var bar = state.capsuleEl || (M.isMobileNow() ? ensureCapsuleBar() : null);
    if (!bar) return;
    if (!M.isMobileNow()) {
      bar.hidden = true;
      bar.removeAttribute('data-mh-mode');
      state.capsuleKey = '';
      if (document.body) document.body.classList.remove('mh-has-capsule', 'mh-cap-lib');
      return;
    }

    var tab = (document.body.getAttribute('data-tab') || 'lib').trim();
    var tabLib = document.getElementById('tab-lib');
    var onlineMode = tab === 'lib' && !!(tabLib && tabLib.classList.contains('onlinemode'));
    var mode = '';
    var label = '';
    var detail = '';

    if (tab === 'recycle') {
      var rcRestore = document.getElementById('rcRestore');
      var rcPurge = document.getElementById('rcPurge');
      var canRest = !!(rcRestore && !rcRestore.disabled);
      var canPurge = !!(rcPurge && !rcPurge.disabled);
      var checkedCnt = document.querySelectorAll('#rcList input[type=checkbox]:checked').length;
      if (checkedCnt > 0 && (canRest || canPurge)) {
        mode = 'recycle';
        label = '已选 ' + checkedCnt + ' 项';
        detail = (canRest ? '1' : '0') + (canPurge ? '1' : '0');
      }
    } else if (tab === 'lib' && !onlineMode && document.body.classList.contains('has-selbar')) {
      var libCount = (root.SEL && typeof root.SEL.size === 'number')
        ? root.SEL.size
        : (parseInt((document.getElementById('libSelCount') || {}).textContent, 10) || 0);
      if (libCount > 0) {
        var upBtn = document.querySelector('#libBatchActs [data-libop="batchQueue"]');
        var canUp = !!(upBtn && !upBtn.hidden && !upBtn.disabled);
        mode = 'lib';
        label = '已选 ' + libCount + ' 本';
        detail = canUp ? '1' : '0';
      }
    }

    var key = mode + '|' + label + '|' + detail;
    if (state.capsuleKey === key) return;
    state.capsuleKey = key;

    bar.textContent = '';
    if (!mode) {
      bar.hidden = true;
      bar.removeAttribute('data-mh-mode');
      document.body.classList.remove('mh-has-capsule', 'mh-cap-lib');
      return;
    }

    bar.setAttribute('data-mh-mode', mode);
    var txt = document.createElement('span');
    txt.className = 'mh-cap-txt';
    txt.textContent = label;
    bar.appendChild(txt);

    var acts = document.createElement('div');
    acts.className = 'mh-cap-acts';

    if (mode === 'recycle') {
      if (detail[0] === '1') {
        acts.appendChild(makeCapBtn('放回所选', 'pri', function () {
          M.clickById('rcRestore');
          if (M.scheduleSync) M.scheduleSync('capsule');
        }));
      }
      if (detail[1] === '1') {
        acts.appendChild(makeCapBtn('彻底删除', 'danger', function () {
          M.clickById('rcPurge');
          if (M.scheduleSync) M.scheduleSync('capsule');
        }));
      }
    } else if (mode === 'lib') {
      acts.appendChild(makeCapBtn('更多', 'ghost', openLibBatchSheet));
      if (detail[0] === '1') {
        acts.appendChild(makeCapBtn('上传', 'pri', function () {
          var btn = document.querySelector('#libBatchActs [data-libop="batchQueue"]');
          if (btn) btn.click();
          if (M.scheduleSync) M.scheduleSync('capsule');
        }));
      }
      var clrBtn = makeCapBtn('', 'ghost icon', function () {
        var clr = document.getElementById('libClearSel');
        if (clr) clr.click();
        else if (root.SEL && typeof root.SEL.clear === 'function') root.SEL.clear();
        if (M.scheduleSync) M.scheduleSync('capsule');
      });
      clrBtn.setAttribute('aria-label', '取消选择');
      clrBtn.appendChild(M.icon('close', 16));
      acts.appendChild(clrBtn);
    }

    bar.appendChild(acts);
    bar.hidden = false;
    document.body.classList.add('mh-has-capsule');
    document.body.classList.toggle('mh-cap-lib', mode === 'lib');
  }

  function syncResumePlacement() {
    var state = M.state;
    var resume = document.getElementById('railResume');
    if (!resume) return;
    if (!state.resumeHome) {
      state.resumeHome = { parent: resume.parentNode, next: resume.nextSibling };
    }
    var restoreHome = function () {
      var home = state.resumeHome;
      if (!home || !home.parent) return;
      if (home.next && home.next.parentNode === home.parent) {
        home.parent.insertBefore(resume, home.next);
      } else {
        home.parent.appendChild(resume);
      }
    };
    // #railResume stays in place: the poster rail renders inline in the lib/anime header.
    // Only clean up legacy residue left by older builds that moved the node into a sheet.
    var legacySheetHost = resume.closest
      ? resume.closest('.mh-rr-sheet, .mh-rr-sheet-body, .mh-rr-sheet-scrim')
      : null;
    if (legacySheetHost || resume.classList.contains('mh-rr-in-sheet')) {
      resume.classList.remove('mh-rr-in-sheet');
      restoreHome();
    }
    var legacySheets = document.querySelectorAll('.mh-rr-sheet-scrim, .mh-rr-sheet');
    for (var s = 0; s < legacySheets.length; s += 1) {
      var staleSheet = legacySheets[s];
      if (staleSheet.parentNode && !staleSheet.querySelector('#railResume')) {
        staleSheet.parentNode.removeChild(staleSheet);
      }
    }
    if (!M.isMobileNow()) {
      if (state.resumeHome.parent && resume.parentNode !== state.resumeHome.parent) restoreHome();
      if (M.syncResumeView) M.syncResumeView();
      return;
    }
    var tab = (document.body.getAttribute('data-tab') || '').trim();
    if (tab === 'anime') {
      var aniBody = document.getElementById('aniBody');
      if (aniBody && aniBody.parentNode && resume.parentNode !== aniBody.parentNode) {
        aniBody.parentNode.insertBefore(resume, aniBody);
      }
    } else if (tab === 'lib') {
      var libContent = document.getElementById('libContent');
      if (libContent && libContent.parentNode && resume.parentNode !== libContent.parentNode) {
        libContent.parentNode.insertBefore(resume, libContent);
      }
    }
    if (M.syncResumeView) M.syncResumeView();
  }

  function enhanceSearchInputs() {
    if (typeof document === 'undefined') return;
    try { ensureFinderClearButtons(); } catch (e) { }
    var sels = ['#rtSearch', '#onQ', '.afqin'];
    for (var i = 0; i < sels.length; i += 1) {
      var nodes = document.querySelectorAll(sels[i]);
      for (var j = 0; j < nodes.length; j += 1) {
        var inp = nodes[j];
        if (!inp.getAttribute('enterkeyhint')) inp.setAttribute('enterkeyhint', 'search');
        if (!inp.__mhSearchBlurBound) {
          inp.__mhSearchBlurBound = true;
          inp.addEventListener('keydown', function (ev) {
            if (!M.isMobileNow()) return;
            if (ev.key === 'Enter' && !ev.isComposing) {
              var el = ev.target;
              setTimeout(function () { try { el.blur(); } catch (e) { } }, 40);
            }
          });
        }
      }
    }
  }

  /* .afqbox 左侧清除钮（幂等；清空派发 .afqin 原生监听的 input/change） */
  function ensureFinderClearButtons() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    try {
      var boxes = document.querySelectorAll('.afqbox');
      for (var i = 0; i < boxes.length; i += 1) {
        var box = boxes[i];
        var inp = box.querySelector ? box.querySelector('.afqin') : null;
        if (!inp) continue;
        var existed = box.querySelector('.mh-afq-clr');
        if (existed) { if (existed.hidden !== !inp.value) existed.hidden = !inp.value; continue; }
        (function (box, inp) {
          var btn = document.createElement('button');
          btn.type = 'button'; btn.className = 'mh-afq-clr'; btn.setAttribute('aria-label', '清空');
          var iconNode = null;
          try { iconNode = M.icon ? M.icon('close', 14) : null; } catch (e) { iconNode = null; }
          if (iconNode && typeof iconNode.nodeType === 'number') { btn.appendChild(iconNode); } else { btn.textContent = '×'; }
          btn.hidden = !inp.value;
          btn.addEventListener('click', function (ev) {
            if (ev && ev.preventDefault) ev.preventDefault();
            if (ev && ev.stopPropagation) ev.stopPropagation();
            inp.value = ''; btn.hidden = true;
            for (var k = 0, names = ['input', 'change']; k < names.length; k += 1) {
              var evt = null;
              try { evt = typeof Event === 'function' ? new Event(names[k], { bubbles: true }) : null; } catch (e) { evt = null; }
              if (!evt && document.createEvent) {
                try { evt = document.createEvent('Event'); evt.initEvent(names[k], true, false); } catch (e2) { evt = null; }
              }
              if (evt) { try { inp.dispatchEvent(evt); } catch (e3) { } }
            }
            try { inp.focus(); } catch (e4) { }
          });
          if (!inp.__mhClrSyncBound) {
            inp.__mhClrSyncBound = true;
            inp.addEventListener('input', function () { btn.hidden = !inp.value; });
          }
          box.insertBefore(btn, inp);
        })(box, inp);
      }
    } catch (e) { }
  }

  function bindSoftKeyboardState() {
    var state = M.state;
    if (typeof window === 'undefined' || window.__mhKbBound) return;
    window.__mhKbBound = true;

    function isEditable(el) {
      if (!el || !el.tagName) return false;
      var tag = el.tagName.toUpperCase();
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        var tp = (el.type || 'text').toLowerCase();
        return tp !== 'checkbox' && tp !== 'radio' && tp !== 'range' && tp !== 'button' && tp !== 'submit' && tp !== 'file';
      }
      return !!el.isContentEditable;
    }

    function syncKb() {
      if (!M.isMobileNow() || !document.body) {
        if (document.body) document.body.classList.remove('mh-kb-open');
        if (document.documentElement) document.documentElement.style.setProperty('--m-kb-h', '0px');
        return;
      }
      var curW = window.innerWidth || 0;
      if (Math.abs(curW - (state.kbLastW || 0)) > 60) {
        state.kbLastW = curW;
        state.kbBaseH = 0;
      }
      var editableFocused = isEditable(document.activeElement);
      var vv = window.visualViewport;
      var shrunk = false;
      if (vv) {
        if (document.documentElement && vv.height > 0) {
          document.documentElement.style.setProperty('--m-vh', Math.round(vv.height) + 'px');
        }
        if (!editableFocused) state.kbBaseH = Math.max(state.kbBaseH, vv.height, window.innerHeight || 0);
        var refH = Math.max(window.innerHeight || 0, state.kbBaseH || 0);
        shrunk = (refH - vv.height) > 120;
      }
      var kbOpen = !!(editableFocused && shrunk);
      var kb = kbOpen && vv ? Math.max(0, Math.round((window.innerHeight || 0) - vv.height - (vv.offsetTop || 0))) : 0;
      if (document.documentElement) document.documentElement.style.setProperty('--m-kb-h', kb + 'px');
      document.body.classList.toggle('mh-kb-open', kbOpen);
    }

    if (window.visualViewport) window.visualViewport.addEventListener('resize', syncKb);
    document.addEventListener('focusin', function () { setTimeout(syncKb, 80); }, true);
    document.addEventListener('focusout', function () { setTimeout(syncKb, 120); }, true);
  }

  M.ensureTopBar = ensureTopBar;
  M.syncTopBar = syncTopBar;
  M.closeLibInlineSearch = closeLibInlineSearch;
  M.ensureCapsuleBar = ensureCapsuleBar;
  M.syncCapsuleBar = syncCapsuleBar;
  M.syncResumePlacement = syncResumePlacement;
  M.enhanceSearchInputs = enhanceSearchInputs;
  M.ensureFinderClearButtons = ensureFinderClearButtons;
  M.bindSoftKeyboardState = bindSoftKeyboardState;
})(typeof globalThis !== 'undefined' ? globalThis : window);
