/** 子模块：chrome-sheets.js（从 chrome.js 拆分）：顶栏弹出菜单（书库/动画排序/存储切换）。 */
window.MHCHROME_SHEETS = function (C) {
  'use strict';
  var root = C.root, M = C.M, MHWEB = C.MHWEB;
  function openStoreSwitch() {
    if (typeof root.openStorePicker === 'function') {
      root.openStorePicker();
      return;
    }
    var storeBtn = document.getElementById('libStoreBtn');
    if (storeBtn && !storeBtn.hidden) {
      storeBtn.click();
      return;
    }
    openLibMoreSheet();
  }

  function openLibMoreSheet() {
    var sheet = M.ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    head.textContent = '';

    var info = document.createElement('div');
    info.className = 'mh-csheet-info';
    var b = document.createElement('b');
    b.textContent = '筛选与书架选项';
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

    var activeCat = (root.LIB && root.LIB.category) ? String(root.LIB.category).trim() : '';
    var catRow = document.createElement('button');
    catRow.type = 'button';
    catRow.className = 'primary mh-csheet-cta';
    catRow.appendChild(M.iconForName('', M.icon('filter')));
    var cLbl = document.createElement('span');
    cLbl.textContent = activeCat ? ('分类筛选 · ' + activeCat) : '打开分类与筛选';
    catRow.appendChild(cLbl);
    catRow.addEventListener('click', function () {
      M.closeCardSheet();
      setTimeout(function () { M.clickById('libCatBtn'); }, 40);
    });
    body.appendChild(catRow);

    if (activeCat) {
      var clrChips = document.createElement('div');
      clrChips.className = 'mh-csheet-chips';
      var clr = document.createElement('button');
      clr.type = 'button';
      clr.className = 'mh-csheet-chip on';
      clr.textContent = '清除分类（查看全部）';
      clr.addEventListener('click', function () {
        var allBtn = document.querySelector('#rtList .rtchip.all');
        if (allBtn) allBtn.click();
        else if (root.LIB) {
          root.LIB.category = '';
          if (typeof root.renderLibrary === 'function') root.renderLibrary();
        }
        M.closeCardSheet();
        if (M.scheduleSync) M.scheduleSync();
      });
      clrChips.appendChild(clr);
      body.appendChild(clrChips);
    }

    var libView = M.getActiveViewMode('viewSw', 'data-view');
    var grid = document.createElement('div');
    grid.className = 'mh-csheet-grid';
    grid.appendChild(M.makeQuickTile(
      libView === 'thumb' ? '切换列表' : '切换网格',
      M.iconForName('', M.icon(libView === 'thumb' ? 'list' : 'grid')),
      '',
      function () { M.toggleViewSwitch('viewSw'); }
    ));
    grid.appendChild(M.makeQuickTile('刷新书库', M.iconForName('', M.icon('refresh')), '', function () {
      if (MHWEB.vfs && MHWEB.vfs.needsPermRoots && MHWEB.vfs.needsPermRoots.size > 0) {
        MHWEB.vfs.reauthorizeAll().finally(function () { M.clickById('reloadLib'); });
      } else {
        M.clickById('reloadLib');
      }
    }));
    grid.appendChild(M.makeQuickTile('切换书库', M.iconForName('', M.icon('layers')), '', function () {
      setTimeout(openStoreSwitch, 40);
    }));
    grid.appendChild(M.makeQuickTile('更多管理', M.iconForName('', M.icon('moreVert', 18)), '', function () {
      setTimeout(function () { M.clickById('libMoreBtn'); }, 40);
    }));
    body.appendChild(grid);
    M.showCardSheet();
  }

  function openAnimeSortSheet() {
    var sheet = M.ensureCardSheet();
    var head = sheet.querySelector('.mh-csheet-head');
    var body = sheet.querySelector('.mh-csheet-body');
    head.textContent = '';

    var info = document.createElement('div');
    info.className = 'mh-csheet-info';
    var b = document.createElement('b');
    b.textContent = '排序、筛选与管理';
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

    var viewTitle = document.createElement('div');
    viewTitle.className = 'mh-csheet-sec';
    viewTitle.textContent = '视图模式';
    body.appendChild(viewTitle);

    var viewChips = document.createElement('div');
    viewChips.className = 'mh-csheet-chips';
    var aniView = M.getActiveViewMode('aniViewSw', 'data-aview');
    [
      { val: 'thumb', label: '海报网格' },
      { val: 'card', label: '详细列表' },
    ].forEach(function (opt) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mh-csheet-chip' + (aniView === opt.val ? ' on' : '');
      chip.textContent = opt.label;
      chip.addEventListener('click', function () {
        var btn = document.querySelector('#aniViewSw button[data-aview="' + opt.val + '"]');
        if (btn) btn.click();
        M.closeCardSheet();
        if (M.scheduleSync) M.scheduleSync();
      });
      viewChips.appendChild(chip);
    });
    body.appendChild(viewChips);

    var sortTitle = document.createElement('div');
    sortTitle.className = 'mh-csheet-sec';
    sortTitle.textContent = '排序方式';
    body.appendChild(sortTitle);

    var sortChips = document.createElement('div');
    sortChips.className = 'mh-csheet-chips';
    var sortBtns = document.querySelectorAll('#aniSortSw button[data-asort]');
    for (var i = 0; i < sortBtns.length; i += 1) {
      (function (orig) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mh-csheet-chip' + (orig.classList.contains('on') ? ' on' : '');
        chip.textContent = orig.textContent.trim();
        chip.addEventListener('click', function () {
          orig.click();
          M.closeCardSheet();
          if (M.scheduleSync) M.scheduleSync();
        });
        sortChips.appendChild(chip);
      })(sortBtns[i]);
    }
    body.appendChild(sortChips);

    var filBtns = document.querySelectorAll('#aniFilterSw button[data-afil]');
    if (filBtns.length) {
      var filTitle = document.createElement('div');
      filTitle.className = 'mh-csheet-sec';
      filTitle.textContent = '观看进度';
      body.appendChild(filTitle);

      var filChips = document.createElement('div');
      filChips.className = 'mh-csheet-chips';
      for (var j = 0; j < filBtns.length; j += 1) {
        (function (orig) {
          var chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'mh-csheet-chip' + (orig.classList.contains('on') ? ' on' : '');
          chip.textContent = orig.textContent.trim();
          chip.addEventListener('click', function () {
            orig.click();
            M.closeCardSheet();
            if (M.scheduleSync) M.scheduleSync();
          });
          filChips.appendChild(chip);
        })(filBtns[j]);
      }
      body.appendChild(filChips);
    }

    var actTitle = document.createElement('div');
    actTitle.className = 'mh-csheet-sec';
    actTitle.textContent = '书库管理';
    body.appendChild(actTitle);

    var actGrid = document.createElement('div');
    actGrid.className = 'mh-csheet-grid';
    actGrid.appendChild(M.makeQuickTile('重新扫描', M.iconForName('', M.icon('refresh')), '', function () {
      if (root.MHANIME && typeof root.MHANIME.scan === 'function') root.MHANIME.scan();
      else setTimeout(function () { (typeof window !== 'undefined' && typeof window.openAnimeMore === 'function' ? window.openAnimeMore() : M.clickById('libMoreBtn')); }, 40);
    }));
    actGrid.appendChild(M.makeQuickTile('追更与更多', M.iconForName('', M.icon('moreVert', 18)), '', function () {
      setTimeout(function () { (typeof window !== 'undefined' && typeof window.openAnimeMore === 'function' ? window.openAnimeMore() : M.clickById('libMoreBtn')); }, 40);
    }));
    body.appendChild(actGrid);

    M.showCardSheet();
  }

  return { openStoreSwitch: openStoreSwitch, openLibMoreSheet: openLibMoreSheet, openAnimeSortSheet: openAnimeSortSheet };
};
